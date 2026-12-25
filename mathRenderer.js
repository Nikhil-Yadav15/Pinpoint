/**
 * Pinpoint — Formula (LaTeX -> native MathML) UI Renderer
 *
 * CSP-safe, zero-dependency converter for displaying saved LaTeX formulas
 * (`\[...\]`, `\(...\)`, `$$...$$`, `$...$`, and undelimited KaTeX selections)
 * as native MathML inside the sidebar, falling back to plain `textContent` otherwise.
 */
(function () {
  'use strict';

  const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';
  const MATH_DELIM_RE = /(\\\[[\s\S]*?\\\]|\$\$[\s\S]*?\$\$|\\\([\s\S]*?\\\)|\$(?!\s)[^\n$]+?(?<!\s)\$)/g;

  const LATEX_SYMBOLS = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
    zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
    lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
    rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
    phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ',
    Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
    times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', ast: '∗', star: '⋆',
    approx: '≈', neq: '≠', ne: '≠', leq: '≤', le: '≤', geq: '≥', ge: '≥',
    equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝', ll: '≪', gg: '≫',
    infty: '∞', partial: '∂', nabla: '∇', sum: '∑', prod: '∏', int: '∫', iint: '∬', oint: '∮',
    to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔',
    Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', mapsto: '↦',
    in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', cup: '∪', cap: '∩',
    forall: '∀', exists: '∃', neg: '¬', land: '∧', lor: '∨', empty: '∅', emptyset: '∅',
    angle: '∠', perp: '⊥', parallel: '∥', degree: '°', circ: '∘',
    lvert: '|', rvert: '|', lVert: '‖', rVert: '‖', langle: '⟨', rangle: '⟩', mid: '∣',
    dots: '…', ldots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱',
    quad: '\u2001', qquad: '\u2001\u2001', ',': '\u2009', ';': '\u2005', ':': '\u2004', ' ': '\u00A0'
  };

  const LARGE_OPS = new Set(['∑', '∏', '∫', '∬', '∮', 'lim']);

  function mathEl(tag, text) {
    const el = document.createElementNS(MATHML_NS, tag);
    if (text !== undefined) el.textContent = text;
    return el;
  }

  /**
   * Parses a subset of LaTeX math into native MathML DOM nodes (CSP-safe, zero dependencies).
   */
  function parseLatexMathToMathML(tex, displayMode) {
    const math = mathEl('math');
    math.setAttribute('display', displayMode ? 'block' : 'inline');
    let pos = 0;
    const len = tex.length;

    function skipWs() {
      while (pos < len && /\s/.test(tex[pos])) pos++;
    }

    function readBracedGroup() {
      skipWs();
      if (pos >= len) return mathEl('mrow');
      if (tex[pos] === '{') {
        pos++;
        const row = parseSequence('}');
        if (pos < len && tex[pos] === '}') pos++;
        return row;
      }
      return parseAtom();
    }

    function readBracketGroup() {
      skipWs();
      if (pos < len && tex[pos] === '[') {
        pos++;
        const start = pos;
        let depth = 1;
        while (pos < len && depth > 0) {
          if (tex[pos] === '[') depth++;
          else if (tex[pos] === ']') depth--;
          if (depth > 0) pos++;
        }
        const inner = tex.slice(start, pos);
        if (pos < len && tex[pos] === ']') pos++;
        return parseLatexFragment(inner);
      }
      return null;
    }

    function readRawTextGroup() {
      skipWs();
      if (pos >= len) return '';
      if (tex[pos] === '{') {
        pos++;
        let depth = 1;
        const start = pos;
        while (pos < len && depth > 0) {
          if (tex[pos] === '{') depth++;
          else if (tex[pos] === '}') depth--;
          if (depth > 0) pos++;
        }
        const out = tex.slice(start, pos);
        if (pos < len && tex[pos] === '}') pos++;
        return out;
      }
      return tex[pos++] || '';
    }

    function parseAtom() {
      skipWs();
      if (pos >= len) return null;
      const ch = tex[pos];

      if (ch === '{') {
        return readBracedGroup();
      }

      if (ch === '\\') {
        pos++;
        if (pos >= len) return mathEl('mo', '\\');
        // Single-character escaped symbol like \{ \} \, \; \: \|
        if (!/[a-zA-Z]/.test(tex[pos])) {
          const sym = tex[pos++];
          if (LATEX_SYMBOLS[sym]) {
            const mspace = mathEl('mspace');
            const widths = { ',': '0.167em', ':': '0.222em', ';': '0.278em', ' ': '0.333em' };
            mspace.setAttribute('width', widths[sym] || '0.25em');
            return mspace;
          }
          return mathEl('mo', sym);
        }
        const start = pos;
        while (pos < len && /[a-zA-Z]/.test(tex[pos])) pos++;
        const cmd = tex.slice(start, pos);

        if (cmd === 'left' || cmd === 'right') {
          skipWs();
          let delim = '';
          if (tex[pos] === '\\') {
            pos++;
            if (pos < len && /[a-zA-Z]/.test(tex[pos])) {
              const dStart = pos;
              while (pos < len && /[a-zA-Z]/.test(tex[pos])) pos++;
              const dCmd = tex.slice(dStart, pos);
              delim = LATEX_SYMBOLS[dCmd] || dCmd;
            } else {
              delim = tex[pos++] || '';
            }
          } else {
            delim = tex[pos++] || '';
          }
          if (delim === '.') return mathEl('mrow');
          return mathEl('mo', delim);
        }

        if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
          const num = readBracedGroup();
          const den = readBracedGroup();
          const frac = mathEl('mfrac');
          frac.append(num, den);
          return frac;
        }

        if (cmd === 'sqrt') {
          const idx = readBracketGroup();
          const body = readBracedGroup();
          if (idx) {
            const mroot = mathEl('mroot');
            mroot.append(body, idx);
            return mroot;
          }
          const msqrt = mathEl('msqrt');
          msqrt.appendChild(body);
          return msqrt;
        }

        if (cmd === 'text' || cmd === 'textrm' || cmd === 'mbox') {
          return mathEl('mtext', readRawTextGroup());
        }

        if (cmd === 'mathrm' || cmd === 'operatorname' || cmd === 'mathbf' || cmd === 'textbf' || cmd === 'mathit' || cmd === 'mathcal' || cmd === 'mathbb') {
          const inner = readBracedGroup();
          if (cmd === 'mathbf' || cmd === 'textbf') inner.setAttribute('mathvariant', 'bold');
          else if (cmd === 'mathrm' || cmd === 'operatorname') inner.setAttribute('mathvariant', 'normal');
          return inner;
        }

        if (cmd === 'vec' || cmd === 'hat' || cmd === 'bar' || cmd === 'overline' || cmd === 'dot' || cmd === 'tilde') {
          const accentMap = { vec: '→', hat: '^', bar: '¯', overline: '¯', dot: '˙', tilde: '˜' };
          const mover = mathEl('mover');
          mover.setAttribute('accent', 'true');
          mover.append(readBracedGroup(), mathEl('mo', accentMap[cmd]));
          return mover;
        }

        if (cmd === 'underline') {
          const munder = mathEl('munder');
          munder.setAttribute('accentunder', 'true');
          munder.append(readBracedGroup(), mathEl('mo', '_'));
          return munder;
        }

        if (cmd === 'lim' || cmd === 'sin' || cmd === 'cos' || cmd === 'tan' || cmd === 'log' || cmd === 'ln' || cmd === 'exp' || cmd === 'max' || cmd === 'min') {
          return mathEl('mi', cmd);
        }

        if (LATEX_SYMBOLS[cmd]) {
          const sym = LATEX_SYMBOLS[cmd];
          const isLetter = /[a-zA-Z\u0370-\u03FF]/.test(sym);
          return mathEl(isLetter ? 'mi' : 'mo', sym);
        }

        return mathEl('mi', cmd);
      }

      if (/[0-9]/.test(ch)) {
        const start = pos;
        while (pos < len && /[0-9.]/.test(tex[pos])) pos++;
        return mathEl('mn', tex.slice(start, pos));
      }

      if (/[a-zA-Z]/.test(ch)) {
        pos++;
        return mathEl('mi', ch);
      }

      pos++;
      return mathEl('mo', ch);
    }

    function parseSequence(stopChar) {
      const row = mathEl('mrow');
      while (pos < len) {
        skipWs();
        if (pos >= len) break;
        if (stopChar && tex[pos] === stopChar) break;

        let base = parseAtom();
        if (!base) break;

        let sub = null;
        let sup = null;
        while (pos < len) {
          skipWs();
          if (tex[pos] === '_' && !sub) {
            pos++;
            sub = readBracedGroup();
          } else if (tex[pos] === '^' && !sup) {
            pos++;
            sup = readBracedGroup();
          } else {
            break;
          }
        }

        if (sub || sup) {
          const useUnderOver = LARGE_OPS.has(base.textContent);
          if (sub && sup) {
            const node = mathEl(useUnderOver ? 'munderover' : 'msubsup');
            node.append(base, sub, sup);
            base = node;
          } else if (sub) {
            const node = mathEl(useUnderOver ? 'munder' : 'msub');
            node.append(base, sub);
            base = node;
          } else {
            const node = mathEl(useUnderOver ? 'mover' : 'msup');
            node.append(base, sup);
            base = node;
          }
        }

        row.appendChild(base);
      }
      return row.childNodes.length === 1 ? row.firstChild : row;
    }

    function parseLatexFragment(fragmentTex) {
      const subMath = parseLatexMathToMathML(fragmentTex, false);
      const row = mathEl('mrow');
      while (subMath.firstChild) row.appendChild(subMath.firstChild);
      return row.childNodes.length === 1 ? row.firstChild : row;
    }

    math.appendChild(parseSequence(null));
    return math;
  }

  /**
   * Detects undelimited LaTeX / KaTeX Selection.toString() blobs (e.g.
   * "ZC∣=12πfC\lvert Z_C\rvert=\frac{1}{2\pi fC}∣ZC∣=2πfC1") and extracts { before, latex, after }.
   */
  function extractUndelimitedKatex(raw) {
    // Must contain at least one LaTeX backslash command or braced sub/superscript
    const firstCmdMatch = /\\[a-zA-Z]+|[_^]\{/.exec(raw);
    if (!firstCmdMatch) return null;

    let start = firstCmdMatch.index;
    // Include single-letter base before _{...} or ^{...} (e.g., Y_{\text{total}})
    if ((raw[start] === '_' || raw[start] === '^') && start > 0 && /[A-Za-z0-9]/.test(raw[start - 1])) {
      start--;
    }

    // Walk forward from `start` over LaTeX tokens (commands, {...}, _, ^, operators, short vars)
    // until we hit either end of string or a duplicate KaTeX HTML tail / prose.
    let pos = start;
    let lastLatexEnd = start;
    let braceDepth = 0;
    while (pos < raw.length) {
      const ch = raw[pos];
      if (ch === '{') {
        braceDepth++;
        pos++;
        lastLatexEnd = pos;
      } else if (ch === '}') {
        if (braceDepth > 0) braceDepth--;
        pos++;
        lastLatexEnd = pos;
      } else if (ch === '\\') {
        pos++;
        if (pos < raw.length && /[a-zA-Z]/.test(raw[pos])) {
          while (pos < raw.length && /[a-zA-Z]/.test(raw[pos])) pos++;
        } else if (pos < raw.length) {
          pos++;
        }
        lastLatexEnd = pos;
      } else if (braceDepth > 0 || ch === '_' || ch === '^' || /[0-9=+\-*/.,()|]/.test(ch) || ch === ' ') {
        pos++;
        if (ch !== ' ') lastLatexEnd = pos;
      } else if (/[A-Za-z]/.test(ch)) {
        // Stop if we hit a multi-letter word outside braces that looks like KaTeX HTML duplicate (e.g. "Ytotal=") or prose
        const rest = raw.slice(pos);
        if (/^[A-Za-z]{2,}\s*=/.test(rest) || /^[a-z]{3,}\s+[a-z]{2,}/.test(rest)) {
          break;
        }
        pos++;
        lastLatexEnd = pos;
      } else {
        break;
      }
    }

    const latex = raw.slice(start, lastLatexEnd).trim();
    if (!latex || !/\\[a-zA-Z]+|[_^]\{/.test(latex)) return null;

    let before = raw.slice(0, start);
    let after = raw.slice(lastLatexEnd);

    // Strip KaTeX MathML duplicate before `start` (e.g. "ZC∣=12πfC" before "\lvert Z_C\rvert=...")
    // It typically sits immediately before `start` with no spaces and contains "=" or math symbols.
    const dupBeforeMatch = /([^\s]*[=+\-*/∣|πΩωαβγΔ∑∫][^\s]*)$/.exec(before);
    if (dupBeforeMatch && (latex.includes('=') || dupBeforeMatch[1].length >= 2)) {
      before = before.slice(0, before.length - dupBeforeMatch[1].length);
    }

    // Strip KaTeX HTML duplicate after `lastLatexEnd` (e.g. "∣ZC∣=2πfC1")
    const dupAfterMatch = /^([^\s]*[=+\-*/∣|πΩωαβγΔ∑∫][^\s]*)/.exec(after);
    if (dupAfterMatch && (latex.includes('=') || dupAfterMatch[1].length >= 2)) {
      after = after.slice(dupAfterMatch[1].length);
    }

    return { before, latex, after };
  }

  /**
   * Renders bookmark quote text into `quoteEl`, formatting LaTeX formulas (`\[...\]`, `\(...\)`, `$$...$$`, `$...$`)
   * as well as undelimited KaTeX selections with native MathML, falling back to plain `textContent` otherwise.
   */
  function renderQuoteWithMath(quoteEl, text) {
    if (!quoteEl) return;
    const raw = text || '';
    MATH_DELIM_RE.lastIndex = 0;
    if (!MATH_DELIM_RE.test(raw)) {
      const katexParts = extractUndelimitedKatex(raw);
      if (!katexParts) {
        quoteEl.classList.remove('has-math');
        quoteEl.textContent = raw;
        return;
      }
      quoteEl.textContent = '';
      quoteEl.classList.add('has-math');
      if (katexParts.before.trim()) {
        quoteEl.appendChild(document.createTextNode(katexParts.before));
      }
      const isBlock = !katexParts.before.trim() && !katexParts.after.trim();
      const wrapper = document.createElement(isBlock ? 'div' : 'span');
      wrapper.className = isBlock ? 'cgpt-bm-math-block' : 'cgpt-bm-math-inline';
      wrapper.appendChild(parseLatexMathToMathML(katexParts.latex, isBlock));
      quoteEl.appendChild(wrapper);
      if (katexParts.after.trim()) {
        quoteEl.appendChild(document.createTextNode(katexParts.after));
      }
      return;
    }

    quoteEl.textContent = '';
    quoteEl.classList.add('has-math');
    MATH_DELIM_RE.lastIndex = 0;

    let lastIdx = 0;
    let match;
    while ((match = MATH_DELIM_RE.exec(raw)) !== null) {
      if (match.index > lastIdx) {
        let plain = raw.slice(lastIdx, match.index);
        // Trim extra blank newline right before a display math block
        if (match[0].startsWith('\\[') || match[0].startsWith('$$')) {
          plain = plain.replace(/\n+$/, '');
        }
        if (plain) quoteEl.appendChild(document.createTextNode(plain));
      }

      const token = match[0];
      const isDisplay = token.startsWith('\\[') || token.startsWith('$$');
      const inner = token.slice(token.startsWith('$$') || token.startsWith('\\[') || token.startsWith('\\(') ? 2 : 1,
        token.endsWith('$$') || token.endsWith('\\]') || token.endsWith('\\)') ? -2 : -1).trim();

      const wrapper = document.createElement(isDisplay ? 'div' : 'span');
      wrapper.className = isDisplay ? 'cgpt-bm-math-block' : 'cgpt-bm-math-inline';
      wrapper.appendChild(parseLatexMathToMathML(inner, isDisplay));
      quoteEl.appendChild(wrapper);

      lastIdx = MATH_DELIM_RE.lastIndex;
      if (isDisplay && raw[lastIdx] === '\n') {
        lastIdx++;
      }
    }

    if (lastIdx < raw.length) {
      const tail = raw.slice(lastIdx).replace(/^\n+/, '');
      if (tail) quoteEl.appendChild(document.createTextNode(tail));
    }
  }

  window.CGPTBookmarkerMath = {
    parseLatexMathToMathML,
    extractUndelimitedKatex,
    renderQuoteWithMath
  };
})();

