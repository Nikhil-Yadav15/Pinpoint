'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadIdentity() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'identity.js'), 'utf8');
  const windowObj = {};
  const ctx = vm.createContext({ window: windowObj, console });
  vm.runInContext(code, ctx, { filename: 'identity.js' });
  return windowObj.CGPTBookmarkerIdentity;
}

describe('identity.js', () => {
  it('splits multi-id message strings into tokens', () => {
    const { messageIdTokens } = loadIdentity();
    assert.deepEqual(Array.from(messageIdTokens('msg-1 msg-2,msg-3  ')), ['msg-1', 'msg-2', 'msg-3']);
    assert.deepEqual(Array.from(messageIdTokens(null)), []);
  });

  it('reaches strong confidence on fresh page load once URL and DOM stabilize', () => {
    const { createIdentityTracker } = loadIdentity();
    let t = 0;
    const tracker = createIdentityTracker({
      getUrlChatId: () => 'chat-a',
      getMountedIds: () => new Set(['m1', 'm2']),
      getTitle: () => 'My Chat',
      now: () => t
    });

    let snap = tracker.poll();
    assert.equal(snap.strong, false);

    t = 1200;
    snap = tracker.poll();
    assert.equal(snap.strong, true);
    assert.equal(snap.urlId, 'chat-a');
  });

  it('blocks strong confidence while old chat messages remain mounted after URL switch', () => {
    const { createIdentityTracker } = loadIdentity();
    let t = 0;
    let urlId = 'chat-a';
    let ids = new Set(['a1', 'a2']);

    const tracker = createIdentityTracker({
      getUrlChatId: () => urlId,
      getMountedIds: () => ids,
      now: () => t
    });

    tracker.poll();
    t = 1500;
    assert.equal(tracker.poll().strong, true);

    // URL switches to chat-b, but chat-a's messages are still on screen
    urlId = 'chat-b';
    t = 2000;
    assert.equal(tracker.poll().strong, false);

    t = 3500;
    let snap = tracker.poll();
    assert.equal(snap.strong, false);
    assert.equal(snap.weak, false);

    // After WEAK_SETTLE_MS (6000ms) without contradiction, weak becomes true
    t = 8100;
    snap = tracker.poll();
    assert.equal(snap.strong, false);
    assert.equal(snap.weak, true);

    // Once chat-b's real messages mount and stabilize, strong becomes true
    ids = new Set(['b1', 'b2']);
    t = 8200;
    assert.equal(tracker.poll().strong, false);
    t = 8900;
    assert.equal(tracker.poll().strong, true);
  });

  it('trusts / -> /c/<id> transition with same messages (new chat saved)', () => {
    const { createIdentityTracker } = loadIdentity();
    let t = 0;
    let urlId = null;
    const ids = new Set(['n1']);

    const tracker = createIdentityTracker({
      getUrlChatId: () => urlId,
      getMountedIds: () => ids,
      now: () => t
    });

    tracker.poll();
    t = 1500;
    assert.equal(tracker.poll().strong, true);

    urlId = 'new-chat-123';
    t = 2000;
    tracker.poll();
    t = 3300;
    assert.equal(tracker.poll().strong, true);
  });

  it('computes safe additive identity patches and ignores generic titles', () => {
    const { computeIdentityPatches, GENERIC_TITLE } = loadIdentity();
    const bookmarks = [
      {
        id: 'bm1',
        messageId: 'm1 m2',
        conversationId: null,
        conversationIds: [],
        conversationTitle: GENERIC_TITLE
      },
      {
        id: 'bm2',
        messageId: 'm3',
        conversationId: 'branch-parent',
        conversationIds: ['branch-parent'],
        conversationTitle: 'Old Title'
      },
      {
        id: 'bm3',
        messageId: 'other-msg',
        conversationId: 'other-chat',
        conversationIds: ['other-chat'],
        conversationTitle: 'Other'
      }
    ];

    const patches = computeIdentityPatches(
      bookmarks,
      {
        urlId: 'chat-x',
        strong: true,
        ids: new Set(['m2', 'm3']),
        title: 'Fresh Title',
        titleFresh: true
      },
      '/c/chat-x'
    );

    assert.equal(patches.bm1.conversationId, 'chat-x');
    assert.deepEqual(Array.from(patches.bm1.conversationIds), ['chat-x']);
    assert.equal(patches.bm1.conversationPath, '/c/chat-x');
    assert.equal(patches.bm1.conversationTitle, 'Fresh Title');

    // Branch bookmark keeps its original parent chat ID and adds chat-x
    assert.deepEqual(Array.from(patches.bm2.conversationIds), ['branch-parent', 'chat-x']);
    assert.equal(patches.bm2.conversationId, undefined);

    // Unrelated bookmark is untouched
    assert.equal(patches.bm3, undefined);
  });
});
