#!/usr/bin/env node
/**
 * Terminal entry point for debugging the browser side without an MCP client.
 *
 *   node src/cli.js doctor
 *   node src/cli.js login jimeng
 *   node src/cli.js recon jimeng
 *   node src/cli.js generate jimeng "一只戴墨镜的柴犬"
 */

import os from 'node:os';
import path from 'node:path';
import { Browser, IMAGE_DIR, findChrome, resolveCropSpec, cropSavedFiles } from './browser.js';
import { sleep } from './cdp.js';
import jimeng from './providers/jimeng.js';
import nanobanana from './providers/nanobanana.js';
import openai from './providers/openai.js';

const PROVIDERS = { jimeng, nanobanana, openai };
const [cmd, a1, ...rest] = process.argv.slice(2);

function provider(name) {
  const p = PROVIDERS[name || 'jimeng'];
  if (!p) throw new Error(`Unknown provider: ${name}. Known: ${Object.keys(PROVIDERS).join(', ')}`);
  return p;
}

async function withBrowser(fn) {
  const browser = new Browser();
  try {
    return await fn(browser);
  } finally {
    if (!process.env.IMAGEGEN_KEEP_BROWSER) await browser.close();
  }
}

if (cmd === 'doctor') {
  console.log('engine      :', process.env.IMAGEGEN_ENGINE || 'chrome');
  console.log('chrome      :', findChrome() || 'NOT FOUND');
  console.log('obscura     :', process.env.OBSCURA_BIN || 'obscura');
  console.log('images      :', IMAGE_DIR);
  const browser = new Browser();
  const info = await browser.ensureServer();
  console.log('browser     :', info.Browser, '| CDP', info['Protocol-Version']);
  await browser.close();
  process.exit(0);
}

if (cmd === 'login') {
  const p = provider(a1);
  const out = await withBrowser(async (browser) => {
    const page = await browser.ensurePage();
    console.log(`\n打开 ${p.label} 登录页…`);
    const res = await p.ensureLoggedIn(page, {
      timeoutMs: Number(rest[0] || 300000),
      onQr: async ({ screenshot, agreed }) => {
        console.log(`\n✅ 请用手机扫码（二维码截图）: ${screenshot}`);
        console.log(`   勾选协议: ${agreed}`);
        console.log('\n扫码后我会一直等，登录成功会自动继续…\n');
      },
    });
    return res;
  });
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.loggedIn ? 0 : 1);
}

if (cmd === 'recon') {
  const p = provider(a1);
  await withBrowser(async (browser) => {
    const page = await browser.ensurePage();
    console.log(JSON.stringify(await p.recon(page), null, 2));
  });
  await sleep(100);
  process.exit(0);
}

if (cmd === 'generate') {
  const p = provider(a1);
  let aspectRatio;
  let keepWatermark = false;
  let transparent = false;
  let format = 'auto';
  let crop;
  const referenceImages = [];
  const promptParts = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--ratio' && rest[i + 1]) {
      aspectRatio = rest[++i];
    } else if (arg === '--ref' && rest[i + 1]) {
      const raw = rest[++i];
      const expanded = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
      referenceImages.push(path.resolve(process.cwd(), expanded));
    } else if (arg === '--transparent') {
      transparent = true;
    } else if (arg === '--format' && rest[i + 1]) {
      format = rest[++i];
    } else if (arg === '--keep-watermark') {
      keepWatermark = true;
    } else if (arg === '--crop' && rest[i + 1]) {
      crop = JSON.parse(rest[++i]);
    } else {
      promptParts.push(arg);
    }
  }
  const prompt = promptParts.join(' ').trim();
  if (!prompt) throw new Error('Usage: generate <provider> [--ratio 3:4] [--transparent] [--format png|svg] [--ref path] [--keep-watermark] [--crop \'{"bottom":0.1}\'] "<prompt>"');
  const out = await withBrowser(async (browser) => {
    const page = await browser.ensurePage();
    return p.generate(page, { prompt, aspectRatio, transparent, format, referenceImages });
  });
  if (out.ok) {
    const effectiveCrop = resolveCropSpec({ providerId: p.id, crop, keepWatermark });
    if (effectiveCrop) {
      out.files = cropSavedFiles(out.files.filter((f) => f.path), effectiveCrop);
      out.crop = effectiveCrop;
    }
  }
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : 1);
}

console.log('Usage: node src/cli.js <doctor|login|recon|generate> [provider] [args]');
process.exit(1);
