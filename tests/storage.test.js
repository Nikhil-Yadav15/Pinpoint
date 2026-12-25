'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadStorage(initialData = {}) {
  const store = { ...initialData };
  const listeners = [];

  const chrome = {
    runtime: { lastError: null },
    storage: {
      local: {
        get(keys, cb) {
          if (keys === null) {
            cb(structuredClone(store));
            return;
          }
          const out = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            if (k in store) out[k] = structuredClone(store[k]);
          }
          cb(out);
        },
        set(obj, cb) {
          for (const [k, v] of Object.entries(obj)) {
            store[k] = structuredClone(v);
          }
          cb();
        },
        remove(keys, cb) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete store[k];
          cb();
        }
      },
      onChanged: {
        addListener(fn) {
          listeners.push(fn);
        },
        removeListener(fn) {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        }
      }
    }
  };

  const windowObj = { location: { pathname: '/c/chat-1' } };
  const code = fs.readFileSync(path.join(__dirname, '..', 'storage.js'), 'utf8');
  const ctx = vm.createContext({ window: windowObj, chrome, console, Date, Promise, Set, Math });
  vm.runInContext(code, ctx, { filename: 'storage.js' });
  return { storage: windowObj.CGPTBookmarkerStorage, store };
}

function sampleAnchor(overrides = {}) {
  return {
    conversationId: 'chat-1',
    conversationTitle: 'Test Chat',
    conversationPath: '/c/chat-1',
    messageId: 'msg-100',
    turnKey: 'turn-1',
    searchUnitKey: 'unit-1:assistant',
    turnTestId: null,
    turnIndex: 0,
    selectedText: 'important insight',
    normalizedText: 'important insight',
    prefixContext: 'Here is an ',
    suffixContext: ' for you.',
    startOffset: 11,
    endOffset: 28,
    responseFingerprint: 'deadbeef:37',
    ...overrides
  };
}

describe('storage.js', () => {
  it('saves bookmarks idempotently and merges chat links', async () => {
    const { storage } = loadStorage();

    const first = await storage.saveBookmark(sampleAnchor());
    assert.equal(first.isDuplicate, false);
    assert.deepEqual(Array.from(first.bookmark.conversationIds), ['chat-1']);

    const second = await storage.saveBookmark(sampleAnchor({ conversationId: 'chat-2' }));
    assert.equal(second.isDuplicate, true);
    assert.equal(second.bookmark.id, first.bookmark.id);
    assert.deepEqual(Array.from(second.bookmark.conversationIds).sort(), ['chat-1', 'chat-2']);

    const all = await storage.getAllBookmarks();
    assert.equal(all.length, 1);
  });

  it('migrates legacy v1 array while preserving backup and normalizing unsaved-root-chat', async () => {
    const legacy = [
      {
        id: 'legacy-1',
        conversationId: 'unsaved-root-chat',
        conversationTitle: 'Legacy Note',
        selectedText: 'hello world',
        createdAt: 100
      }
    ];
    const { storage, store } = loadStorage({ cgpt_text_bookmarks_v1: legacy });

    const all = await storage.getAllBookmarks();
    assert.equal(all.length, 1);
    assert.equal(all[0].id, 'legacy-1');
    assert.equal(all[0].conversationId, null);
    assert.deepEqual(Array.from(all[0].conversationIds), []);
    // Original v1 backup stays intact
    assert.equal(store.cgpt_text_bookmarks_v1.length, 1);
  });

  it('supports collections CRUD and bulk assignment without deleting bookmarks', async () => {
    const { storage } = loadStorage();
    const { bookmark: b1 } = await storage.saveBookmark(sampleAnchor({ messageId: 'm1' }));
    const { bookmark: b2 } = await storage.saveBookmark(sampleAnchor({ messageId: 'm2' }));

    const { collection, existed } = await storage.createCollection('Math');
    assert.equal(existed, false);
    const dup = await storage.createCollection('math');
    assert.equal(dup.existed, true);
    assert.equal(dup.collection.id, collection.id);

    await storage.addManyToCollection(collection.id, [b1.id, b2.id]);
    await storage.renameCollection(collection.id, 'Calculus');

    let lib = await storage.getLibrary();
    assert.equal(lib.collections.length, 1);
    assert.equal(lib.collections[0].name, 'Calculus');
    assert.equal(lib.collections[0].bookmarkIds.length, 2);

    await storage.removeFromCollection(collection.id, b1.id);
    lib = await storage.getLibrary();
    assert.deepEqual(Array.from(lib.collections[0].bookmarkIds), [b2.id]);

    await storage.deleteCollection(collection.id);
    lib = await storage.getLibrary();
    assert.equal(lib.collections.length, 0);
    assert.equal(lib.bookmarks.length, 2);
  });

  it('exports and merges imported backups without overwriting existing records', async () => {
    const { storage: src } = loadStorage();
    const { bookmark: b1 } = await src.saveBookmark(sampleAnchor({ messageId: 'm1' }));
    const { collection } = await src.createCollection('Regex');
    await src.addToCollection(collection.id, b1.id);
    const backup = await src.exportAll();

    const { storage: dst } = loadStorage();
    await dst.saveBookmark(sampleAnchor({ messageId: 'm1', conversationId: 'chat-existing' }));
    const res = await dst.importBookmarks(backup);
    assert.equal(res.added, 0);
    assert.equal(res.merged, 1);
    assert.equal(res.collectionsAdded, 1);
    assert.equal(res.collectionLinks, 1);

    const lib = await dst.getLibrary();
    assert.equal(lib.bookmarks.length, 1);
    assert.deepEqual(Array.from(lib.bookmarks[0].conversationIds).sort(), ['chat-1', 'chat-existing']);
    assert.equal(lib.collections[0].name, 'Regex');
    assert.deepEqual(Array.from(lib.collections[0].bookmarkIds), [b1.id]);
  });

  it('probes storage and cleans up throw-away key', async () => {
    const { storage, store } = loadStorage();
    assert.equal(await storage.probeStorage(), true);
    assert.equal('cfg:probe' in store, false);
  });

  it('consumes pending cross-chat jump exactly once', async () => {
    const { storage } = loadStorage();
    const { bookmark } = await storage.saveBookmark(sampleAnchor());
    await storage.setPendingJump(bookmark.id);
    const first = await storage.consumePendingJump();
    assert.equal(first.id, bookmark.id);
    const second = await storage.consumePendingJump();
    assert.equal(second, null);
  });

  it('keeps ChatGPT and Gemini bookmarks, collections, and pending jumps isolated', async () => {
    const { storage, store } = loadStorage({
      // Legacy ChatGPT record with no provider field
      'bm2:legacy_gpt': {
        id: 'legacy_gpt',
        conversationId: 'shared-id-1',
        conversationIds: ['shared-id-1'],
        selectedText: 'legacy chatgpt quote',
        createdAt: 100
      }
    });

    const gptSave = await storage.saveBookmark(sampleAnchor({ messageId: 'same-msg', provider: 'chatgpt' }));
    const gemSave = await storage.saveBookmark(sampleAnchor({ messageId: 'same-msg', provider: 'gemini' }));
    assert.notEqual(gptSave.bookmark.id, gemSave.bookmark.id);

    const gptCol = await storage.createCollection('Math', 'chatgpt');
    const gemCol = await storage.createCollection('Math', 'gemini');
    assert.equal(gptCol.existed, false);
    assert.equal(gemCol.existed, false);
    assert.notEqual(gptCol.collection.id, gemCol.collection.id);

    await storage.addToCollection(gptCol.collection.id, gptSave.bookmark.id);
    await storage.addToCollection(gemCol.collection.id, gemSave.bookmark.id);

    const gptLib = await storage.getLibrary('chatgpt');
    assert.equal(gptLib.bookmarks.length, 2);
    assert.ok(gptLib.bookmarks.every((b) => b.provider === 'chatgpt'));
    assert.equal(gptLib.collections.length, 1);
    assert.equal(gptLib.collections[0].id, gptCol.collection.id);

    const gemLib = await storage.getLibrary('gemini');
    assert.equal(gemLib.bookmarks.length, 1);
    assert.equal(gemLib.bookmarks[0].provider, 'gemini');
    assert.equal(gemLib.collections.length, 1);
    assert.equal(gemLib.collections[0].id, gemCol.collection.id);

    // Pending jump for Gemini must NOT be consumed or deleted by a ChatGPT tab
    await storage.setPendingJump(gemSave.bookmark.id, 'gemini');
    assert.equal(await storage.consumePendingJump('chatgpt'), null);
    assert.ok('cgpt_pending_jump_v1' in store);
    const consumed = await storage.consumePendingJump('gemini');
    assert.equal(consumed.id, gemSave.bookmark.id);
  });

  it('preserves exact ChatGPT legacy bookmark ID hash when provider is omitted or chatgpt', async () => {
    const { storage } = loadStorage();
    const implicit = await storage.saveBookmark(sampleAnchor({ messageId: 'm-hash' }));
    const explicit = await storage.saveBookmark(sampleAnchor({ messageId: 'm-hash', provider: 'chatgpt' }));
    assert.equal(explicit.isDuplicate, true);
    assert.equal(explicit.bookmark.id, implicit.bookmark.id);
  });

  it('defaults Gemini conversation title and isolates same-named collections on import', async () => {
    const { storage: src } = loadStorage();
    const { bookmark: gemBm } = await src.saveBookmark(
      sampleAnchor({ messageId: 'g-1', provider: 'gemini', conversationTitle: '' })
    );
    assert.equal(gemBm.conversationTitle, 'Gemini Conversation');
    const { collection: gemCol } = await src.createCollection('Study', 'gemini');
    await src.addToCollection(gemCol.id, gemBm.id);
    const backup = await src.exportAll();

    const { storage: dst } = loadStorage();
    const { collection: gptCol } = await dst.createCollection('Study', 'chatgpt');
    const res = await dst.importBookmarks(backup);
    assert.equal(res.added, 1);
    assert.equal(res.collectionsAdded, 1);

    const gptLib = await dst.getLibrary('chatgpt');
    const gemLib = await dst.getLibrary('gemini');
    assert.equal(gptLib.collections.length, 1);
    assert.equal(gptLib.collections[0].id, gptCol.id);
    assert.equal(gptLib.collections[0].bookmarkIds.length, 0);
    assert.equal(gemLib.collections.length, 1);
    assert.equal(gemLib.collections[0].provider, 'gemini');
    assert.deepEqual(Array.from(gemLib.collections[0].bookmarkIds), [gemBm.id]);
  });
});
