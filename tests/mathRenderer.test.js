'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeMockEl(tag, ns = null) {
  const attrs = {};
  const classes = new Set();
  const childNodes = [];
  let textVal = '';

  const el = {
    tagName: tag,
    namespaceURI: ns,
    attrs,
    childNodes,
    parentNode: null,
    get firstChild() {
      return childNodes[0] || null;
    },
    get textContent() {
      if (childNodes.length === 0) return textVal;
      return childNodes.map((c) => c.textContent).join('');
    },
    set textContent(v) {
      childNodes.length = 0;
      textVal = String(v);
    },
    set className(v) {
      classes.clear();
      String(v).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    classList: {
      add(c) {
        classes.add(c);
      },
      remove(c) {
        classes.delete(c);
      },
      contains(c) {
        return classes.has(c);
      }
    },
    setAttribute(k, v) {
      attrs[k] = String(v);
    },
    getAttribute(k) {
      return attrs[k];
    },
    appendChild(child) {
      // Mirror DOM behavior: moving a node detaches it from its previous parent
      if (child && child.parentNode && Array.isArray(child.parentNode.childNodes)) {
        const idx = child.parentNode.childNodes.indexOf(child);
        if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
      }
      if (child) child.parentNode = el;
      childNodes.push(child);
      return child;
    },
    append(...children) {
      for (const child of children) el.appendChild(child);
    }
  };
  return el;
}

function loadMath() {
  const document = {
    createElement: (tag) => makeMockEl(tag),
    createElementNS: (ns, tag) => makeMockEl(tag, ns),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) })
  };
  const windowObj = {};
  const code = fs.readFileSync(path.join(__dirname, '..', 'mathRenderer.js'), 'utf8');
  const ctx = vm.createContext({ window: windowObj, document, Set });
  vm.runInContext(code, ctx, { filename: 'mathRenderer.js' });
  return { math: windowObj.CGPTBookmarkerMath, makeMockEl };
}

describe('mathRenderer.js', () => {
  it('parses fractions, roots, Greek symbols, and scripts into native MathML', () => {
    const { math } = loadMath();
    const node = math.parseLatexMathToMathML('\\frac{\\alpha}{x^2} + \\sqrt[3]{y_1}', true);
    assert.equal(node.tagName, 'math');
    assert.equal(node.getAttribute('display'), 'block');

    const row = node.firstChild;
    assert.equal(row.tagName, 'mrow');
    assert.equal(row.childNodes[0].tagName, 'mfrac');
    assert.equal(row.childNodes[0].childNodes[0].textContent, 'α');
    assert.equal(row.childNodes[0].childNodes[1].tagName, 'msup');
    assert.equal(row.childNodes[2].tagName, 'mroot');
  });

  it('extracts undelimited KaTeX blobs and strips duplicates', () => {
    const { math } = loadMath();
    const parts = math.extractUndelimitedKatex('ZC∣=12πfC\\lvert Z_C\\rvert=\\frac{1}{2\\pi fC}∣ZC∣=2πfC1');
    assert.ok(parts);
    assert.equal(parts.before, '');
    assert.equal(parts.latex, '\\lvert Z_C\\rvert=\\frac{1}{2\\pi fC}');
    assert.equal(parts.after, '');
  });

  it('renders plain text safely without math mode and keeps raw HTML as text', () => {
    const { math, makeMockEl } = loadMath();
    const el = makeMockEl('div');
    math.renderQuoteWithMath(el, '<img src=x onerror=alert(1)>');
    assert.equal(el.classList.contains('has-math'), false);
    assert.equal(el.textContent, '<img src=x onerror=alert(1)>');
    assert.equal(el.childNodes.length, 0);
  });

  it('renders mixed prose and delimited LaTeX formulas', () => {
    const { math, makeMockEl } = loadMath();
    const el = makeMockEl('div');
    math.renderQuoteWithMath(el, 'Energy is $E=mc^2$ always.');
    assert.equal(el.classList.contains('has-math'), true);
    assert.equal(el.childNodes.length, 3);
    assert.equal(el.childNodes[0].textContent, 'Energy is ');
    assert.equal(el.childNodes[1].tagName, 'span');
    assert.equal(el.childNodes[1].firstChild.tagName, 'math');
    assert.equal(el.childNodes[2].textContent, ' always.');
  });

  it('parses multi-letter \\left/\\right delimiters and spacing widths properly', () => {
    const { math } = loadMath();
    const node = math.parseLatexMathToMathML('\\left\\lvert x \\right\\rvert \\, y', false);
    const row = node.firstChild;
    assert.equal(row.childNodes[0].tagName, 'mo');
    assert.equal(row.childNodes[0].textContent, '|');
    assert.equal(row.childNodes[1].textContent, 'x');
    assert.equal(row.childNodes[2].tagName, 'mo');
    assert.equal(row.childNodes[2].textContent, '|');
    assert.equal(row.childNodes[3].tagName, 'mspace');
    assert.equal(row.childNodes[3].getAttribute('width'), '0.167em');
  });
});
