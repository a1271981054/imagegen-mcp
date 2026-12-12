#!/usr/bin/env node
/**
 * imagegen-mcp — generate images through your own logged-in web accounts.
 *
 * Tools:
 *   image_status    engine + per-provider login state
 *   image_login     open a provider's login page, hand back a QR screenshot
 *   image_generate  prompt -> image files on disk
 *   image_recon     dump the live page (for repairing an adapter)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Browser, IMAGE_DIR, findChrome, hasAlphaChannel, postProcess } from './browser.js';
import { McpServer, sleep } from './mcp.js';
import jimeng from './providers/jimeng.js';
import nanobanana from './providers/nanobanana.js';
import openai from './providers/openai.js';

const REGISTRY = new Map(
  [jimeng, nanobanana, openai].filter(Boolean).map((p) => [p.id, p]),
);

const OPENNOMARK_BIN =
  process.env.OPENNOMARK_BIN || path.join(os.homedir(), '.local', 'bin', 'opennomark');

/**
 * Erase a burnt-in corner watermark with OpenNoMark (local LaMa inpainting).
 * Rewrites the file in place; the original is replaced only on success.
 */
function stripWatermark(file) {
  if (!fs.existsSync(OPENNOMARK_BIN)) {
    return { status: 'error', error: `OpenNoMark not found at ${OPENNOMARK_BIN}` };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imagegen-wm-'));
  const res = spawnSync(OPENNOMARK_BIN, [file, '-o', dir, '--json'], {
    encoding: 'utf8',
    timeout: 180000,
  });

  let report = null;
  for (const line of String(res.stdout || '').split('\n').reverse()) {
    if (!line.trim().startsWith('{')) continue;
    try { report = JSON.parse(line); break; } catch {}
  }

  const summary = report?.summary;
  const cleaned = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => f.startsWith('clean_')) : null;

  if (cleaned) {
    const cleanedPath = path.join(dir, cleaned);
    const size = fs.statSync(cleanedPath).size;
    if (size >= 1024) {
      fs.copyFileSync(cleanedPath, file);
      fs.rmSync(dir, { recursive: true, force: true });
      return { status: 'removed', bytes: size };
    }
  }

  fs.rmSync(dir, { recursive: true, force: true });

  // No detection is a normal outcome: Gemini and ChatGPT export clean files.
  if (summary && summary.cleaned === 0) return { status: 'none' };
  const err = String(res.stderr || '')
    .split('\n')
    .filter((l) => l.trim() && !/FutureWarning|warnings\.warn|torch\.jit/.test(l))
    .slice(-2)
    .join(' ')
    .slice(0, 200);
  return { status: 'error', error: err || 'OpenNoMark produced no output' };
}

function providerList() {
  return [...REGISTRY.keys()];
}

function resolveProvider(name) {
  if (!name) return REGISTRY.get('jimeng');
  const p = REGISTRY.get(String(name).toLowerCase());
  if (!p) throw new Error(`未知 provider: ${name}。可选: ${providerList().join(', ')}`);
  return p;
}

const browser = new Browser();

const tools = [
  {
    spec: {
      name: 'image_status',
      description:
        '查看生图能力的当前状态：浏览器引擎是否可用、每个 provider（即梦 jimeng / Gemini nanobanana / ChatGPT openai）是否已登录。生图前先调这个。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    run: async () => {
      const info = await browser.ensureServer().catch((err) => ({ error: String(err.message || err) }));
      if (info.error) return { ok: false, engine: browser.engine, error: info.error };
      const page = await browser.ensurePage();
      const states = {};
      for (const [id, p] of REGISTRY) {
        try {
          states[id] = {
            label: p.label,
            loggedIn: await p.isLoggedIn(page),
            home: p.homeUrl,
          };
        } catch (err) {
          states[id] = { label: p.label, error: String(err.message || err) };
        }
      }
      return {
        ok: true,
        engine: browser.engine,
        chrome: findChrome(),
        imageDir: IMAGE_DIR,
        providers: states,
      };
    },
  },
  {
    spec: {
      name: 'image_login',
      description:
        '让用户扫码登录某个生图网站。返回 savedScreenshot（二维码截图路径）后，把路径告诉用户扫码；本调用会阻塞等待，直到登录成功或超时（默认 5 分钟）。',
      inputSchema: {
        type: 'object',
        properties: {
          provider: { type: 'string', enum: providerList(), description: '要登录的站点，默认 jimeng' },
          timeoutSeconds: { type: 'number', description: '等待扫码的最长秒数，默认 300' },
        },
        additionalProperties: false,
      },
    },
    run: async ({ provider, timeoutSeconds = 300 }) => {
      const p = resolveProvider(provider);
      const page = await browser.ensurePage();
      const res = await p.ensureLoggedIn(page, {
        timeoutMs: Math.max(30, timeoutSeconds) * 1000,
      });
      return {
        ...res,
        provider: p.id,
        message: res.loggedIn
          ? `${p.label} 已登录，可以直接生图。`
          : `${p.label} 登录超时。把 ${res.screenshot} 给用户重新扫码。`,
      };
    },
  },
  {
    spec: {
      name: 'image_generate',
      description:
        '用已登录的网页账号生成图片，自动下载到本地并返回文件路径。图片会保存到 imageDir 下，可直接作为附件或后续处理素材。',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '生图提示词，中英文均可' },
          provider: {
            type: 'string',
            enum: providerList(),
            description: '生图站点：jimeng（即梦 AI，默认）/ nanobanana（Gemini）/ openai（ChatGPT）',
          },
          model: {
            type: 'string',
            description: '可选：指定模型，如 "Seedream 5.5"；页面不是这个模型时会尝试切换，切不过去就报错',
          },
          count: { type: 'number', description: '希望拿到几张，默认 1' },
          aspectRatio: {
            type: 'string',
            description: '比例，如 3:4 / 16:9 / 1:1（支持时生效）',
          },
          transparent: {
            type: 'boolean',
            description: '是否生成透明背景（RGBA 通道）。nanobanana (Nano Banana 3) 原生支持真透明 PNG 输出。',
          },
          format: {
            type: 'string',
            enum: ['auto', 'png', 'svg'],
            description:
              '输出格式：auto / png / svg。注意 Gemini 网页端原生输出真透明 RGBA PNG；选 svg 时若本机已安装 vtracer 会自动转为透明矢量 SVG，否则保留 PNG 并提示。',
          },
          timeoutSeconds: { type: 'number', description: '等待出图的最长秒数，默认 240' },
          outDir: {
            type: 'string',
            description: '可选：图片保存目录，默认 ~/.imagegen-mcp/images；可以传当前工作目录下的相对路径',
          },
          referenceImages: {
            type: 'array',
            items: { type: 'string' },
            description:
              '可选：参考图路径（最多 10 张）。用于图生图 / 换发型 / 换背景等编辑类需求，即梦 / Gemini / ChatGPT 均支持。',
          },
          keepWatermark: {
            type: 'boolean',
            description: '是否保留站点水印。默认 false：即梦 / Gemini 出图后会用 OpenNoMark 自动抹掉角标。',
          },
          pad: {
            type: 'object',
            description:
              '可选：在图片边缘补纯色块（在 crop 之后执行），例如 {"bottom":0.1,"color":"#000000"} 贴一条纯黑硬边色块当标题区。',
            properties: {
              top: { type: 'number' },
              bottom: { type: 'number' },
              left: { type: 'number' },
              right: { type: 'number' },
              topPx: { type: 'number' },
              bottomPx: { type: 'number' },
              leftPx: { type: 'number' },
              rightPx: { type: 'number' },
              color: { type: 'string', description: 'CSS 颜色，默认 #000000' },
            },
            additionalProperties: false,
          },
          crop: {
            type: 'object',
            description:
              '可选：生成后按比例裁边，例如 {"bottom":0.1} 裁掉底部 10%；也可用 bottomPx 等指定像素。改比例、裁边都用它。',
            properties: {
              top: { type: 'number' },
              bottom: { type: 'number' },
              left: { type: 'number' },
              right: { type: 'number' },
              topPx: { type: 'number' },
              bottomPx: { type: 'number' },
              leftPx: { type: 'number' },
              rightPx: { type: 'number' },
            },
            additionalProperties: false,
          },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    },
    run: async ({ prompt, provider, count = 1, aspectRatio, transparent = false, format = 'auto', model, timeoutSeconds = 240, outDir, crop, pad, keepWatermark = false, referenceImages = [] }) => {
      if (!prompt || !String(prompt).trim()) throw new Error('prompt 不能为空');
      const p = resolveProvider(provider);
      const targetDir = outDir ? path.resolve(process.cwd(), outDir) : IMAGE_DIR;
      const wantsTransparent = Boolean(transparent || format === 'svg');
      const resolvedRefs = (referenceImages || [])
        .map((ref) => {
          const s = String(ref || '').trim();
          const expanded = s.startsWith('~/') ? path.join(os.homedir(), s.slice(2)) : s;
          return path.resolve(process.cwd(), expanded);
        })
        .slice(0, 10);
      for (const ref of resolvedRefs) {
        if (!fs.existsSync(ref)) {
          return {
            ok: false,
            provider: p.id,
            error: 'REFERENCE_FILE_NOT_FOUND',
            message: `参考图不存在：${ref}`,
          };
        }
      }
      const page = await browser.ensurePage();
      const res = await browser.run(() =>
        p.generate(page, {
          prompt: String(prompt).trim(),
          count: Math.max(1, Math.min(8, Number(count) || 1)),
          aspectRatio,
          transparent: wantsTransparent,
          format,
          model,
          referenceImages: resolvedRefs,
          timeoutMs: Math.max(30, timeoutSeconds) * 1000,
          outDir: targetDir,
        }),
      );
      if (res.ok) {
        let saved = res.files.filter((f) => f.path);
        const hasCrop = !!(crop && Object.keys(crop).length);
        const hasPad = !!(pad && Object.keys(pad).length);
        if (hasCrop || hasPad) {
          const out = [];
          for (const f of saved) {
            const dest = f.path.replace(/(\.[a-z0-9]+)$/i, '-edited$1');
            const info = postProcess(f.path, dest, {
              crop: hasCrop ? crop : undefined,
              pad: hasPad ? pad : undefined,
            });
            out.push({ ...f, path: dest, original: f.path, width: info.width, height: info.height });
          }
          saved = out;
        }
        let watermark = null;
        if (!keepWatermark && (res.hasWatermark || p.hasWatermark || p.id === 'jimeng')) {
          watermark = [];
          for (const f of saved) {
            if (hasAlphaChannel(f.path)) {
              watermark.push('skipped (rgba alpha)');
              continue;
            }
            const r = stripWatermark(f.path);
            watermark.push(r.status === 'removed' ? 'removed' : r.status === 'none' ? 'none found' : `failed: ${r.error}`);
          }
        }
        let svgNote = null;
        if (format === 'svg') {
          const vtracerBin = process.env.VTRACER_BIN || 'vtracer';
          const whichRes = spawnSync('which', [vtracerBin], { encoding: 'utf8' });
          if (whichRes.status === 0 && whichRes.stdout.trim()) {
            const nextSaved = [];
            for (const f of saved) {
              const svgPath = f.path.replace(/\.[a-z0-9]+$/i, '.svg');
              const conv = spawnSync(vtracerBin, ['--input', f.path, '--output', svgPath], {
                encoding: 'utf8',
                timeout: 60000,
              });
              if (conv.status === 0 && fs.existsSync(svgPath)) {
                nextSaved.push({ ...f, path: svgPath, rasterPath: f.path });
              } else {
                nextSaved.push(f);
              }
            }
            saved = nextSaved;
          } else {
            svgNote =
              'Gemini 网页版 Nano Banana 3 原生输出真透明 RGBA PNG（未开放网页端原生 .svg 导出）；已为你保留真透明 PNG。如需自动转真矢量 .svg，可安装 vtracer（brew install vtracer）或接入 Gemini API / Google Flow。';
          }
        }
        const files = saved.map((f) => f.path);
        const alpha = saved.map((f) => hasAlphaChannel(f.path));
        return {
          ok: true,
          provider: p.id,
          model: res.model,
          ...(watermark ? { watermark } : {}),
          ...(alpha.some(Boolean) ? { alpha } : {}),
          ...(svgNote ? { note: svgNote } : {}),
          files,
          ...(hasCrop || hasPad
            ? {
                edit: {
                  ...(hasCrop ? { crop } : {}),
                  ...(hasPad ? { pad } : {}),
                  size: saved.map((f) => `${f.width}x${f.height}`),
                },
              }
            : {}),
          seconds: Math.round((res.elapsedMs || 0) / 1000),
          message: `已生成 ${files.length} 张，保存在 ${targetDir}`,
        };
      }
      return {
        ok: false,
        provider: p.id,
        error: res.error,
        message: res.message,
        hint:
          res.error === 'NOT_LOGGED_IN'
            ? '先调用 image_login。'
            : '可以调用 image_recon 看页面当前状态，或把错误给用户。',
      };
    },
  },
  {
    spec: {
      name: 'image_recon',
      description:
        '调试用：打开某个 provider 的页面并返回 URL、标题、输入框、按钮、大图数量、是否登录。适配器失效时用它看现场。',
      inputSchema: {
        type: 'object',
        properties: {
          provider: { type: 'string', enum: providerList() },
          url: { type: 'string', description: '可选，直接打开指定地址' },
        },
        additionalProperties: false,
      },
    },
    run: async ({ provider, url }) => {
      const p = resolveProvider(provider);
      const page = await browser.ensurePage();
      if (url) await page.goto(url, { timeoutMs: 60000 });
      else await page.goto(p.homeUrl, { timeoutMs: 60000 });
      await sleep(2500);
      const shot = await browser.screenshotTo(path.join(IMAGE_DIR, `recon-${p.id}.png`));
      return {
        provider: p.id,
        screenshot: shot,
        ...(await p.recon(page)),
      };
    },
  },
];

const server = new McpServer({ name: 'imagegen-mcp', version: '0.1.0', tools });

async function shutdown() {
  await browser.close().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.start();
