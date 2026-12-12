/**
 * ChatGPT (chatgpt.com) — image generation through the web app.
 *
 * The composer is a ProseMirror contenteditable, the send control only appears
 * once there is text, and results arrive as blob: URLs inside the transcript.
 */

import fs from 'node:fs';
import path from 'node:path';
import { IMAGE_DIR, downloadImage, sniffImageExt } from '../browser.js';
import { sleep } from '../cdp.js';

export const id = 'openai';
export const label = 'ChatGPT';
export const origin = 'https://chatgpt.com';
export const homeUrl = `${origin}/`;
export const loginUrl = `${origin}/`;

const COMPOSER = '.ProseMirror, #prompt-textarea, [contenteditable="true"]';

export async function isLoggedIn(page) {
  // Session cookie check works whatever tab is active.
  const cookies = await page.cookies([origin]).catch(() => []);
  const names = cookies.map((c) => c.name);
  // The session cookie is chunked, so it arrives as `...session-token.0/.1`.
  if (names.some((n) => /^__Secure-(next-auth|authjs)\.session-token/.test(n))) return true;

  const host = await page.eval('location.host').catch(() => '');
  if (!/chatgpt\.com$/.test(host)) return false;
  const url = await page.url().catch(() => '');
  if (/\/auth\/|\/login/.test(url)) return false;
  return page
    .eval(
      `(() => {
        const text = document.body.innerText || '';
        if (/登录以获取|Log in to|Sign in to/i.test(text)) return false;
        return !!document.querySelector(${JSON.stringify(COMPOSER)});
      })()`,
      { timeoutMs: 15000 },
    )
    .catch(() => false);
}

export async function ensureLoggedIn(page, { timeoutMs = 300000, onQr } = {}) {
  await page.goto(loginUrl, { timeoutMs: 60000 });
  await sleep(4000);
  if (await isLoggedIn(page)) return { loggedIn: true, already: true };

  const shot = path.join(IMAGE_DIR, `login-${id}.png`);
  await page.screenshot().then((buf) => {
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    fs.writeFileSync(shot, buf);
  });
  if (onQr) await onQr({ screenshot: shot });

  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await sleep(3000);
    if (await isLoggedIn(page)) return { loggedIn: true, screenshot: shot, waitedMs: Date.now() - started };
  }
  return { loggedIn: false, screenshot: shot, reason: 'login timeout' };
}

/** Attach reference images through the hidden file input (no native picker). */
async function attachImages(page, files) {
  for (const file of files.slice(0, 10)) {
    if (!fs.existsSync(file)) return { ok: false, error: `reference file not found: ${file}` };
  }

  for (const file of files.slice(0, 10)) {
    const state = await page
      .eval(
        `(() => {
          const img = [...document.querySelectorAll('input[type=file]')].find((i) => (i.accept || '').startsWith('image/'));
          if (!img) return null;
          img.setAttribute('data-imagegen', 'attach');
          const form = img.closest('form') || document;
          const prevImgs = form.querySelectorAll('img').length;
          const prevRemove = [...form.querySelectorAll('button[aria-label]')].filter((b) =>
            /移除|Remove/i.test(b.getAttribute('aria-label') || ''),
          ).length;
          return { prevImgs, prevRemove };
        })()`,
        { timeoutMs: 10000 },
      )
      .catch(() => null);
    if (!state) return { ok: false, error: 'image input not found' };

    await page.setFileInput('[data-imagegen="attach"]', [file]);
    await page
      .waitFor(
        `(() => {
          const input = document.querySelector('[data-imagegen="attach"]');
          const form = (input && input.closest('form')) || document.querySelector('form') || document;
          const loadedImgs = [...form.querySelectorAll('img')].filter((i) => i.complete && i.naturalWidth > 0).length;
          const spinners = form.querySelectorAll('[role="progressbar"], .animate-spin').length;
          const removeBtns = [...form.querySelectorAll('button[aria-label]')].filter((b) =>
            /移除|Remove/i.test(b.getAttribute('aria-label') || ''),
          ).length;
          return spinners === 0 && (loadedImgs > ${state.prevImgs} || removeBtns > ${state.prevRemove});
        })()`,
        { timeoutMs: 120000, intervalMs: 500, label: '参考图上传' },
      )
      .catch(() => {});
    await sleep(600);
  }
  return { ok: true };
}

export async function generate(page, options = {}) {
  const { prompt, count = 1, timeoutMs = 300000, outDir = IMAGE_DIR, referenceImages = [] } = options;

  // The landing page is a fresh chat; never reuse an old conversation.
  await page.goto(homeUrl, { timeoutMs: 60000 });
  await sleep(3500);

  if (!(await isLoggedIn(page))) {
    return { ok: false, error: 'NOT_LOGGED_IN', message: 'ChatGPT 未登录，先调用 image_login。' };
  }

  if (referenceImages.length) {
    const attached = await attachImages(page, referenceImages);
    if (!attached.ok) {
      return { ok: false, error: 'REFERENCE_UPLOAD_FAILED', message: `参考图上传失败：${attached.error}` };
    }
  }

  const before = new Set(
    (await page.images({ minWidth: 300 }).catch(() => []))
      .map((i) => i.src),
  );

  await page.setValue(COMPOSER, prompt);
  await sleep(600);

  const sent = await page
    .eval(
      `(() => {
        const btn = [...document.querySelectorAll('button')].find((b) => {
          const label = b.getAttribute('aria-label') || '';
          return b.offsetParent && !b.disabled && /发送|Send/i.test(label);
        });
        if (btn) { btn.click(); return 'button'; }
        return null;
      })()`,
      { timeoutMs: 10000 },
    )
    .catch(() => null);

  if (!sent) await page.pressKey('Enter');
  const submittedAt = Date.now();

  let found = [];
  const started = Date.now();
  let lastText = '';
  const pickGenerated = (imgs) =>
    imgs.filter(
      (i) =>
        !before.has(i.src) &&
        i.w >= 400 &&
        i.h >= 300 &&
        (i.dw || 0) >= 280 &&
        !/用户附件|Uploaded image/i.test(i.alt || ''),
    );

  while (Date.now() - started < timeoutMs) {
    await sleep(3000);
    const now = await page.images({ minWidth: 300 }).catch(() => []);
    const fresh = pickGenerated(now);
    if (fresh.length) {
      // Wait briefly if ChatGPT is still finalizing streaming/additional tiles.
      const waitDone = Date.now();
      while (Date.now() - waitDone < 20000) {
        const busy = await page
          .eval(
            `!![...document.querySelectorAll('button')].find((b) => b.offsetParent && /停止|Stop/i.test(b.getAttribute('aria-label') || ''))`,
            { timeoutMs: 5000 },
          )
          .catch(() => false);
        if (!busy) break;
        await sleep(1500);
      }
      const settled = pickGenerated(await page.images({ minWidth: 300 }).catch(() => []));
      found = settled.length ? settled : fresh;
      break;
    }
    lastText = await page
      .eval(`(document.body.innerText || '').slice(-400)`)
      .catch(() => '');
    if (/无法生成|can't generate|policy|违反|出错了/i.test(lastText)) break;
  }

  if (!found.length) {
    return {
      ok: false,
      error: 'NO_IMAGE',
      message: `等了 ${Math.round(timeoutMs / 1000)}s 没等到图片。`,
      tail: lastText.slice(-160),
      elapsedMs: Date.now() - submittedAt,
    };
  }

  const files = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (let i = 0; i < Math.min(found.length, Math.max(count, 1)); i++) {
    const img = found[i];
    const dest = path.join(outDir, `${id}-${stamp}-${i + 1}.png`);
    try {
      const saved = await downloadImage(img.src, dest, { page, referer: homeUrl });
      const real = sniffImageExt(saved.path);
      if (real && real !== 'png') {
        const fixed = saved.path.replace(/\.[a-z0-9]+$/i, `.${real}`);
        fs.renameSync(saved.path, fixed);
        saved.path = fixed;
      }
      files.push({ ...saved, width: img.w, height: img.h, source: img.src.slice(0, 60) });
    } catch (err) {
      files.push({ error: String(err.message || err), source: img.src.slice(0, 60) });
    }
  }

  return {
    ok: files.some((f) => !f.error),
    provider: id,
    files,
    elapsedMs: Date.now() - submittedAt,
    pageUrl: await page.url().catch(() => ''),
  };
}

export async function recon(page) {
  if (!/chatgpt\.com/.test(await page.url())) await page.goto(homeUrl, { timeoutMs: 60000 });
  await sleep(2500);
  return page.eval(
    `(() => ({
      url: location.href,
      title: document.title,
      composers: [...document.querySelectorAll(${JSON.stringify(COMPOSER)})].map((e) => ({ tag: e.tagName, visible: !!e.offsetParent })),
      buttons: [...document.querySelectorAll('button[aria-label]')].map((b) => b.getAttribute('aria-label')).slice(0, 16),
      images: [...document.images].filter((i) => i.naturalWidth >= 300).map((i) => ({ w: i.naturalWidth, h: i.naturalHeight, src: i.src.slice(0, 50) })).slice(-4),
    }))()`,
    { timeoutMs: 20000 },
  );
}

export default { id, label, origin, homeUrl, loginUrl, isLoggedIn, ensureLoggedIn, generate, recon };
