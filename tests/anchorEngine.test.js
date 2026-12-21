'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeNode(type, props = {}) {
  const node = {
    nodeType: type,
    parentElement: null,
    children: [],
    ...props
  };
  return node;
}

function textNode(value, parentElement) {
  const n = makeNode(3, { nodeValue: value, parentElement });
  if (parentElement) parentElement.children.push(n);
  return n;
}

function elementNode(tagName, attrs = {}, parentElement = null) {
  const el = makeNode(1, {
    tagName: tagName.toUpperCase(),
    parentElement,
    attrs,
    matches(selectorList) {
      return selectorList.split(',').some((raw) => {
        const s = raw.trim();
        if (s.startsWith('.')) return (this.attrs.class || '').split(/\s+/).includes(s.slice(1));
        const attrMatch = s.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (attrMatch) {
          const val = this.attrs[attrMatch[1]];
          return attrMatch[2] === undefined ? val !== undefined : val === attrMatch[2];
        }
        return this.tagName.toLowerCase() === s.toLowerCase();
      });
    }
  });
  if (parentElement) parentElement.children.push(el);
  return el;
}

function flattenTextNodes(root) {
  const out = [];
  (function walk(node) {
    for (const child of node.children || []) {
      if (child.nodeType === 3) out.push(child);
      else walk(child);
    }
  })(root);
  return out;
}

function makeRange(startNode, startOffset, endNode, endOffset, root) {
  const all = flattenTextNodes(root);
  return {
    startContainer: startNode,
    startOffset,
    endContainer: endNode,
    endOffset,
    toString() {
      const si = all.indexOf(startNode);
      const ei = all.indexOf(endNode);
      if (si === ei) return startNode.nodeValue.slice(startOffset, endOffset);
      let s = startNode.nodeValue.slice(startOffset);
      for (let i = si + 1; i < ei; i++) s += all[i].nodeValue;
      return s + endNode.nodeValue.slice(0, endOffset);
    }
  };
}

function loadAnchorEngine() {
  const NodeFilter = {
    SHOW_TEXT: 4,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3
  };

  const document = {
    createTreeWalker(root, _what, filter) {
      const list = [];
      (function visit(node) {
        for (const child of node.children || []) {
          if (child.nodeType === 3) {
            if (filter.acceptNode(child) === NodeFilter.FILTER_ACCEPT) list.push(child);
          } else {
            // Skip entire subtree if a dummy text node check rejects the parent
            const probe = { nodeType: 3, nodeValue: 'x', parentElement: child };
            if (filter.acceptNode(probe) === NodeFilter.FILTER_REJECT) continue;
            visit(child);
          }
        }
      })(root);
      let idx = 0;
      return {
        nextNode() {
          return idx < list.length ? list[idx++] : null;
        }
      };
    },
    createRange() {
      return {
        startContainer: null,
        startOffset: 0,
        endContainer: null,
        endOffset: 0,
        setStart(n, o) {
          this.startContainer = n;
          this.startOffset = o;
        },
        setEnd(n, o) {
          this.endContainer = n;
          this.endOffset = o;
        },
        toString() {
          if (this.startContainer === this.endContainer) {
            return this.startContainer.nodeValue.slice(this.startOffset, this.endOffset);
          }
          return `${this.startContainer.nodeValue.slice(this.startOffset)}${this.endContainer.nodeValue.slice(0, this.endOffset)}`;
        }
      };
    }
  };

  const windowObj = {
    location: { pathname: '/c/test-chat' },
    CGPTBookmarkerSelectors: {
      SELECTORS: {
        excludedSubtrees: ['.katex-mathml', '[data-cgpt-bm-ui="true"]', 'script', 'style']
      },
      getUrlChatId: () => 'test-chat',
      getConversationTitle: () => 'Test Chat',
      getAssistantMessageMeta: () => ({
        messageId: 'msg-1',
        turnKey: 'turn-1',
        searchUnitKey: 'unit-1:assistant',
        turnTestId: null,
        turnIndex: 0
      })
    }
  };

  const code = fs.readFileSync(path.join(__dirname, '..', 'anchorEngine.js'), 'utf8');
  const ctx = vm.createContext({ window: windowObj, document, NodeFilter, Int32Array, Math });
  vm.runInContext(code, ctx, { filename: 'anchorEngine.js' });
  return windowObj.CGPTBookmarkerAnchorEngine;
}

describe('anchorEngine.js', () => {
  it('computes deterministic FNV-1a fingerprints with length', () => {
    const { computeFingerprint } = loadAnchorEngine();
    const fp1 = computeFingerprint('hello world');
    const fp2 = computeFingerprint('hello world');
    const fp3 = computeFingerprint('hello world!');
    assert.equal(fp1, fp2);
    assert.notEqual(fp1, fp3);
    assert.match(fp1, /^[0-9a-f]{8}:11$/);
  });

  it('round-trips a passage and excludes .katex-mathml subtrees', () => {
    const engine = loadAnchorEngine();
    const root = elementNode('div');
    const p1 = elementNode('p', {}, root);
    const t1 = textNode('Alpha   beta gamma ', p1);
    const mathml = elementNode('span', { class: 'katex-mathml' }, root);
    textNode('HIDDEN_MATHML', mathml);
    const p2 = elementNode('p', {}, root);
    const t2 = textNode('delta epsilon zeta.', p2);

    const map = engine.buildResponseTextMap(root);
    assert.equal(map.normText.includes('HIDDEN_MATHML'), false);
    assert.equal(map.normText, 'Alpha beta gamma delta epsilon zeta.');

    const range = makeRange(t1, 8, t2, 5, root);
    const anchor = engine.createBookmarkAnchor(range, root);
    assert.ok(anchor);
    assert.equal(anchor.normalizedText, 'beta gamma delta');

    const resolved = engine.resolveBookmarkRange(anchor, root);
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.fingerprintChanged, false);
    assert.equal(resolved.range.startContainer, t1);
    assert.equal(resolved.range.endContainer, t2);
  });

  it('disambiguates repeated passages using surrounding prefix/suffix context', () => {
    const engine = loadAnchorEngine();
    const root = elementNode('div');
    const p = elementNode('p', {}, root);
    const full = 'First section has the key rule here. Second section also has the key rule here, with different ending.';
    const t = textNode(full, p);

    const target = 'the key rule here';
    const secondIdx = full.indexOf(target, full.indexOf(target) + 1);
    const range = makeRange(t, secondIdx, t, secondIdx + target.length, root);

    const anchor = engine.createBookmarkAnchor(range, root);
    const resolved = engine.resolveBookmarkRange(anchor, root);
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.range.startOffset, secondIdx);
    assert.equal(resolved.range.endOffset, secondIdx + target.length);
  });

  it('recovers passages with cross-block whitespace mismatch and flags changed responses', () => {
    const engine = loadAnchorEngine();
    const root = elementNode('div');
    const b1 = elementNode('div', {}, root);
    const b2 = elementNode('div', {}, root);
    textNode('Hello', b1);
    textNode('World', b2);

    const fakeBookmark = {
      selectedText: 'Hello World',
      normalizedText: 'Hello World',
      prefixContext: '',
      suffixContext: '',
      startOffset: 0,
      endOffset: 11,
      responseFingerprint: '00000000:11'
    };

    const recovered = engine.resolveBookmarkRange(fakeBookmark, root);
    assert.equal(recovered.status, 'resolved');

    const missing = engine.resolveBookmarkRange({
      ...fakeBookmark,
      selectedText: 'Completely regenerated text',
      normalizedText: 'Completely regenerated text'
    }, root);
    assert.equal(missing.status, 'changed');
  });
});

