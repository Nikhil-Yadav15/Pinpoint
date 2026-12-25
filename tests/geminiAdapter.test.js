'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadGeminiAdapter(opts = {}) {
  const pathname = opts.pathname || '/u/1/app/13ce24eeec790624';
  const title = opts.title || 'Sequential Circuits - Gemini';
  const bodyClasses = new Set(opts.bodyClasses || ['dark-theme']);

  const body = {
    classList: {
      contains: (c) => bodyClasses.has(c)
    }
  };
  const html = {
    classList: {
      contains: () => false
    }
  };
  const document = {
    title,
    body,
    documentElement: html,
    querySelectorAll: opts.querySelectorAll || (() => []),
    querySelector: opts.querySelector || (() => null),
    getElementById: opts.getElementById || (() => null),
    scrollingElement: html
  };
  const windowObj = {
    location: { pathname },
    getComputedStyle: () => ({ backgroundColor: 'rgb(255, 255, 255)', overflowY: 'visible' }),
    matchMedia: () => ({ matches: false })
  };

  const code = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'gemini.js'), 'utf8');
  const ctx = vm.createContext({ window: windowObj, document, Node: { ELEMENT_NODE: 1 }, Set, Array, String, Number });
  vm.runInContext(code, ctx, { filename: 'adapters/gemini.js' });
  return windowObj.CGPTBookmarkerSelectors;
}

describe('adapters/gemini.js', () => {
  it('exposes isolated Gemini metadata and health state key', () => {
    const adapter = loadGeminiAdapter();
    assert.equal(adapter.provider, 'gemini');
    assert.equal(adapter.origin, 'https://gemini.google.com');
    assert.equal(adapter.genericTitle, 'Gemini Conversation');
    assert.equal(adapter.healthStateKey, 'health:gemini');
    assert.equal(adapter.getThemeTarget().classList.contains('dark-theme'), true);
  });

  it('parses chat IDs and builds URLs preserving /u/<n> account prefix', () => {
    const multi = loadGeminiAdapter({ pathname: '/u/1/app/13ce24eeec790624' });
    assert.equal(multi.getUrlChatId(), '13ce24eeec790624');
    assert.equal(multi.buildChatUrl('abcdef1234', null), 'https://gemini.google.com/u/1/app/abcdef1234');
    assert.equal(
      multi.buildChatUrl('abcdef1234', '/u/2/app/abcdef1234'),
      'https://gemini.google.com/u/2/app/abcdef1234'
    );
    assert.equal(
      multi.buildChatUrl('abc', '/u/2/app/abcdef1234'),
      'https://gemini.google.com/u/1/app/abc'
    );

    const single = loadGeminiAdapter({ pathname: '/app/99887766' });
    assert.equal(single.getUrlChatId(), '99887766');
    assert.equal(single.buildChatUrl('abcdef1234', null), 'https://gemini.google.com/app/abcdef1234');

    const home = loadGeminiAdapter({ pathname: '/u/1/app' });
    assert.equal(home.getUrlChatId(), null);
  });

  it('cleans Gemini conversation titles and falls back safely', () => {
    assert.equal(
      loadGeminiAdapter({ title: 'Sequential Circuits - Gemini' }).getConversationTitle(),
      'Sequential Circuits'
    );
    assert.equal(
      loadGeminiAdapter({ title: 'Google Gemini' }).getConversationTitle(),
      'Gemini Conversation'
    );
  });

  it('detects dark and light themes from document.body classes', () => {
    assert.equal(loadGeminiAdapter({ bodyClasses: ['dark-theme'] }).isDarkMode(), true);
    assert.equal(loadGeminiAdapter({ bodyClasses: ['light-theme'] }).isDarkMode(), false);
  });

  it('never matches bare infinite-scroller (avoids Gemini sidebar scroller)', () => {
    const adapter = loadGeminiAdapter();
    assert.equal(adapter.SELECTORS.scrollHosts.includes('infinite-scroller'), false);
    assert.ok(adapter.scrollHostQuery.includes('data-test-id="chat-history-container"'));
  });
});

