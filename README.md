# Pinpoint

Pinpoint lets you bookmark exact sentences, code snippets, and formulas inside ChatGPT responses—and jump straight back to them in one click.

### Why not just use browser bookmarks?

Long ChatGPT threads get messy. Once a conversation grows past a few dozen messages, finding an earlier code block or explanation is a hassle:

- **Browser bookmarks only save the chat URL**, dropping you at the top of the page.
- **`Ctrl+F` fails in long chats** because ChatGPT virtualizes messages—off-screen text does not exist in the DOM until you scroll near it.
- **Standard chat bookmark extensions break** when messages reload, or they rely on fragile turn counts that drift after re-renders.

Pinpoint anchors directly to message IDs and navigates ChatGPT's virtual scroller, bringing you straight back to your passage every time.

### What it does

- **Select & Pin**: Highlight any text in an assistant response and click the floating bookmark button.
- **Deep Jumps**: Scrolls directly to your passage, even in long conversations where ChatGPT unloads off-screen messages.
- **Passage Highlight**: Pulses an emerald glow over the target text so you never lose your place (compositor-only, event-driven so it stays light on CPU/GPU).
- **Math Rendering**: Displays saved LaTeX and KaTeX formulas as native MathML in the sidebar.
- **Collections & Bulk Select**: Group bookmarks across chats (e.g. `Regex`, `Math`, `Prompts`), search in memory, group by chat, and multi-select bookmarks in the current chat to file them together.
- **Page Health Check**: Built-in read-only self-check (plus opt-in debug info with no chat text) to spot when ChatGPT changes its DOM.
- **Backup & Restore**: Export/import all bookmarks and collections as JSON without overwriting existing entries.
- **On/Off Switch**: Pause selection detection, chat linking, and page checks across tabs in one click.
- **100% Local**: No accounts, no backend, no telemetry. Everything lives in your browser's local storage.

### Install

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose this folder.
4. Open [chatgpt.com](https://chatgpt.com), select any response text, and click the bookmark button.

### Architecture

Zero-build Manifest V3 extension with modular content scripts:

- `selectors.js` — ChatGPT DOM adapter (loaded only on `chatgpt.com`).
- `adapters/gemini.js` — Gemini DOM adapter (loaded only on `gemini.google.com`).
- `storage.js` — Per-record `chrome.storage.local` store (with IndexedDB fallback), append-only links, collections, v1→v2 migration, and backup/restore.
- `identity.js` — SPA chat identity tracker so URL/DOM transitions never misfile bookmarks.
- `health.js` — Read-only page compatibility check.
- `anchorEngine.js` — FNV-1a response fingerprinting, normalized text mapping, and context-scored Range reconstruction.
- `mathRenderer.js` — CSP-safe LaTeX/KaTeX → native MathML quote renderer.
- `navigator.js` — Virtualization-aware sweep navigation, scroller probing, and structural diagnostics.
- `content.js` — Extension UI, selection listeners, event-driven highlight overlay, and lifecycle wiring.

### Tests

Run the dependency-free unit tests with Node.js:

```bash
node --test tests/*.test.js
```
