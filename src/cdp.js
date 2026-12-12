/**
 * Minimal Chrome DevTools Protocol client for Obscura.
 *
 * Zero dependencies: Node >= 20 ships a global WebSocket, and the handful of
 * CDP domains we need (Page, Runtime, Input, Network) are enough to drive a
 * real page. Attach to a page target directly (ws://host:port/devtools/page/ID)
 * so there is no session multiplexing to get wrong.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CDP {
  #ws;
  #nextId = 0;
  #pending = new Map();
  #listeners = new Map();
  #closed = false;

  static connect(wsUrl, { timeoutMs = 15000 } = {}) {
    return new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        reject(err);
        return;
      }
      const cdp = new CDP(ws);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error(`CDP connect timeout: ${wsUrl}`));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(cdp);
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`CDP connect failed: ${wsUrl}`));
      });
      ws.addEventListener('close', () => {
        clearTimeout(timer);
        reject(new Error(`CDP socket closed: ${wsUrl}`));
      });
    });
  }

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') this._onMessage(ev.data);
    });
    ws.addEventListener('close', () => {
      this.#closed = true;
      for (const [, p] of this.#pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`CDP closed while waiting for ${p.method}`));
      }
      this.#pending.clear();
    });
    ws.addEventListener('error', () => {});
  }

  _onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const p = this.#pending.get(msg.id);
      if (!p) return;
      this.#pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const err = new Error(`CDP ${p.method}: ${msg.error.message || 'error'} ${msg.error.data || ''}`.trim());
        err.cdpError = msg.error;
        p.reject(err);
      } else {
        p.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg.method) {
      const subs = this.#listeners.get(msg.method);
      if (subs) for (const fn of [...subs]) {
        try { fn(msg.params ?? {}); } catch {}
      }
    }
  }

  on(method, fn) {
    if (!this.#listeners.has(method)) this.#listeners.set(method, new Set());
    this.#listeners.get(method).add(fn);
    return () => this.#listeners.get(method)?.delete(fn);
  }

  send(method, params = {}, { timeoutMs = 30000, sessionId } = {}) {
    if (this.#closed) return Promise.reject(new Error('CDP socket is closed'));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer, method });
      try {
        const frame = { id, method, params };
        if (sessionId) frame.sessionId = sessionId;
        this.#ws.send(JSON.stringify(frame));
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    try { this.#ws.close(); } catch {}
  }
}

export class Page {
  constructor(cdp, { targetId, sessionId } = {}) {
    this.cdp = cdp;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.enabled = false;
  }

  /** Every Page command carries the flat session id of this tab. */
  _send(method, params = {}, timeoutMs = 30000) {
    return this.cdp.send(method, params, { timeoutMs, sessionId: this.sessionId });
  }

  async enable() {
    if (this.enabled) return;
    await Promise.all([
      this._send('Page.enable').catch(() => {}),
      this._send('Runtime.enable').catch(() => {}),
      this._send('Network.enable').catch(() => {}),
    ]);
    this.enabled = true;
  }

  /** Evaluate an expression in the page and return its JSON value. */
  async eval(expression, { timeoutMs = 60000, userGesture = true } = {}) {
    const res = await this._send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture,
        timeout: timeoutMs,
      },
      timeoutMs + 5000,
    );
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      const text = d.exception?.description || d.text || 'evaluation failed';
      throw new Error(`Page script error: ${text}`);
    }
    return res.result?.value;
  }

  async goto(url, { timeoutMs = 60000 } = {}) {
    await this.enable();
    await this._send('Page.navigate', { url }, timeoutMs);
    await this.waitFor('document.readyState === "complete"', { timeoutMs });
  }

  /** Poll an expression until it is truthy. Returns the value. */
  async waitFor(expression, { timeoutMs = 30000, intervalMs = 200, label } = {}) {
    const started = Date.now();
    let lastErr;
    while (Date.now() - started < timeoutMs) {
      try {
        const value = await this.eval(expression, { timeoutMs: 15000 });
        if (value) return value;
        lastErr = undefined;
      } catch (err) {
        lastErr = err;
      }
      await sleep(intervalMs);
    }
    throw new Error(
      `Timed out after ${Math.round((Date.now() - started) / 1000)}s waiting for ${label || expression.slice(0, 120)}` +
        (lastErr ? ` (${lastErr.message})` : ''),
    );
  }

  async url() {
    return this.eval('location.href', { timeoutMs: 15000 });
  }

  async setViewport(width, height, { mobile = false, deviceScaleFactor = 1 } = {}) {
    await this._send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor,
      mobile,
    });
  }

  /** Click the first visible element whose trimmed text equals `text`. */
  async clickText(text, { exact = true, settleMs = 200 } = {}) {
    const hit = await this.eval(
      `(() => {
        const want = ${JSON.stringify(text)};
        const norm = (s) => (s || '').replace(/\\s+/g, '').trim();
        const els = [...document.querySelectorAll('button,a,div,span,li,[role="button"],[role="tab"],[role="option"]')];
        const candidates = els.filter((e) => {
          if (!e.offsetParent) return false;
          const t = norm(e.innerText);
          if (!t) return false;
          return ${exact ? 't === norm(want)' : 't.includes(norm(want))'} && t.length <= Math.max(want.length + 6, 12);
        });
        const el = candidates[candidates.length - 1];
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: el.innerText.trim().slice(0, 40) };
      })()`,
      { timeoutMs: 20000 },
    );
    if (!hit) return null;
    await this.mouseClick(hit.x, hit.y);
    if (settleMs) await sleep(settleMs);
    return hit;
  }

  async title() {
    return this.eval('document.title', { timeoutMs: 15000 });
  }

  async text(limit = 4000) {
    return this.eval(
      `(() => {
        const t = (document.body && document.body.innerText || '').replace(/\\n{3,}/g, '\\n\\n');
        return t.slice(0, ${Number(limit) || 4000});
      })()`,
      { timeoutMs: 20000 },
    );
  }

  async rect(selector) {
    return this.eval(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })()`,
      { timeoutMs: 20000 },
    );
  }

  /** Real mouse click at the centre of the element (not el.click()). */
  async click(selector, { settleMs = 120 } = {}) {
    const r = await this.rect(selector);
    if (!r) throw new Error(`Element not found or not visible: ${selector}`);
    await this.mouseClick(r.x, r.y);
    if (settleMs) await sleep(settleMs);
  }

  async mouseClick(x, y) {
    const base = { x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 };
    await this._send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: base.x, y: base.y, button: 'none' });
    await this._send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await sleep(40);
    await this._send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
  }

  /**
   * Focus an input and type into it with real input events.
   *
   * Obscura's DOM keeps prototype accessors higher up the chain than a browser
   * does (HTMLTextAreaElement.prototype has no `value` descriptor), so setting
   * `.value` from script can miss React's change detection. Typing through
   * Input.insertText goes through the editor pipeline and always lands.
   */
  async setValue(selector, value) {
    const meta = await this.eval(
      `(() => {
        const all = [...document.querySelectorAll(${JSON.stringify(selector)})];
        const el = all.find((e) => e.offsetParent && e.getBoundingClientRect().height > 8) || all[0];
        if (!el) return null;
        el.scrollIntoView({ block: 'center' });
        el.focus();
        const editable = el.isContentEditable;
        if (!editable && typeof el.select === 'function') { try { el.select(); } catch {} }
        return { editable, current: editable ? el.innerText : el.value };
      })()`,
      { timeoutMs: 20000 },
    );
    if (!meta) throw new Error(`Input not found: ${selector}`);

    if (meta.editable) {
      // Rich editors only start listening after a real pointer focus.
      const box = await this.rect(selector);
      if (box) await this.mouseClick(box.x, box.y);
      await sleep(150);
    }

    if (meta.current) {
      // Clear the existing text through the same path as typing.
      await this.eval(
        `(() => {
          const el = document.activeElement;
          if (!el) return false;
          if (el.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          } else if (typeof el.select === 'function') { el.select(); }
          return true;
        })()`,
        { timeoutMs: 10000 },
      );
    }

    if (meta.editable) {
      // Slate/ProseMirror only update their model from real key events;
      // Input.insertText paints the text but leaves the editor state empty.
      for (const ch of value) {
        await this.cdp.send(
          'Input.dispatchKeyEvent',
          { type: 'char', text: ch, unmodifiedText: ch, key: ch },
          { sessionId: this.sessionId, timeoutMs: 20000 },
        );
      }
    } else {
      await this.cdp.send('Input.insertText', { text: value }, { sessionId: this.sessionId, timeoutMs: 30000 });
    }

    const got = await this.eval(
      `(() => {
        const all = [...document.querySelectorAll(${JSON.stringify(selector)})];
        const el = all.find((e) => e.offsetParent && e.getBoundingClientRect().height > 8) || all[0];
        return el ? (el.isContentEditable ? el.innerText : el.value) : null;
      })()`,
      { timeoutMs: 15000 },
    );
    if (!got) throw new Error(`Typing into ${selector} produced no text`);
    return got;
  }

  /**
   * Set rich-text content through execCommand: some editors (Gemini's Quill
   * wrapper) keep their model out of reach of CDP text input but do respond
   * to the browser's own editing command.
   */
  async setValueExec(selector, value) {
    const out = await this.eval(
      `(() => {
        const all = [...document.querySelectorAll(${JSON.stringify(selector)})];
        const el = all.find((e) => e.offsetParent && e.getBoundingClientRect().height > 8) || all[0];
        if (!el) return null;
        el.focus();
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        const ok = document.execCommand('insertText', false, ${JSON.stringify(value)});
        return JSON.stringify({ ok, text: el.innerText || '' });
      })()`,
      { timeoutMs: 20000 },
    );
    if (!out) throw new Error(`Input not found: ${selector}`);
    const parsed = JSON.parse(out);
    if (!parsed.text.trim()) throw new Error(`execCommand typing produced no text in ${selector}`);
    return parsed.text;
  }

  /** Type into a focused element with real key events (slower, more human). */
  async typeText(text, { perCharMs = 12 } = {}) {
    for (const ch of text) {
      await this._send('Input.insertText', { text: ch }).catch(() => {});
      if (perCharMs) await sleep(perCharMs);
    }
  }

  async pressKey(key) {
    await this._send('Input.dispatchKeyEvent', { type: 'keyDown', key, windowsVirtualKeyCode: keyCode(key) });
    await this._send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: keyCode(key) });
  }

  /**
   * Attach files to a file input without the native picker.
   * Uses the DOM domain so pixel-perfect visibility does not matter.
   */
  async setFileInput(selector, files) {
    await this._send('DOM.enable').catch(() => {});
    await this._send('Page.enable').catch(() => {});
    const { root } = await this._send('DOM.getDocument', { depth: 1, pierce: true });
    const found = await this._send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!found?.nodeId) throw new Error(`file input not found: ${selector}`);
    await this._send('DOM.setFileInputFiles', { nodeId: found.nodeId, files });
    return true;
  }

  /** Screenshot to a PNG buffer. */
  async screenshot({ fullPage = false } = {}) {
    if (fullPage) {
      const m = await this._send('Page.getLayoutMetrics');
      const size = m.cssContentSize || m.contentSize;
      await this._send('Emulation.setDeviceMetricsOverride', {
        width: Math.ceil(size.width),
        height: Math.ceil(size.height),
        deviceScaleFactor: 1,
        mobile: false,
      });
      const shot = await this._send('Page.captureScreenshot', { format: 'png' }, 60000);
      await this._send('Emulation.clearDeviceMetricsOverride').catch(() => {});
      return Buffer.from(shot.data, 'base64');
    }
    const shot = await this._send('Page.captureScreenshot', { format: 'png' }, 60000);
    return Buffer.from(shot.data, 'base64');
  }

  async cookies(urls) {
    const res = await this._send('Network.getCookies', urls ? { urls } : {});
    return res.cookies || [];
  }

  async setCookie(cookie) {
    const res = await this._send('Network.setCookie', cookie);
    return res.success !== false;
  }

  async clearCookies() {
    await this._send('Network.clearBrowserCookies').catch(() => {});
  }

  /** Pull every image currently rendered, filtered by natural size. */
  async images({ minSize = 200, minWidth, minHeight } = {}) {
    const minW = Number(minWidth ?? minSize) || 0;
    const minH = Number(minHeight ?? minSize) || 0;
    return this.eval(
      `(() => {
        const out = [];
        const seen = new Set();
        for (const img of document.images) {
          const src = img.currentSrc || img.src || '';
          if (!src || src.startsWith('data:image/svg')) continue;
          const w = img.naturalWidth || img.width || 0;
          const h = img.naturalHeight || img.height || 0;
          if (w < ${minW} || h < ${minH}) continue;
          if (seen.has(src)) continue;
          seen.add(src);
          const box = img.getBoundingClientRect();
          out.push({ src, w, h, dw: Math.round(box.width), dh: Math.round(box.height), alt: img.alt || '' });
        }
        return out;
      })()`,
      { timeoutMs: 20000 },
    );
  }
}

function keyCode(key) {
  const map = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, ArrowDown: 40, ArrowUp: 38 };
  return map[key] || 0;
}

export { sleep };
