# imagegen-mcp

在 agent 里直接生图，用的是**你自己已登录的网页账号**，不需要任何 API key。

支持：即梦 AI（Seedream 5.5）、MiniMax 海螺、Gemini（Nano Banana）、ChatGPT。出图后自动去水印。

```
agent: "生成一张 3:4 竖版封面，赛博朋克霓虹街头"
  → image_generate
  ← ~/.imagegen-mcp/images/jimeng-2026-11-21T11-05-33-000Z-1.png
```

## 为什么是浏览器

这三家的网页版才有你的会员/免费额度，开放 API 是另外一套付费体系。这个服务用本机 Chrome 打开网页、
输入提示词、点生成、再把原图下载回来——和人工操作完全一样，只是不用你动手。

## 依赖

- macOS / Linux / Windows 上装有 Chrome（或 Edge / Chromium）
- Node.js ≥ 20（本机是 22）
- 不需要 `npm install`：整个服务零依赖，CDP 客户端和 MCP 协议都是手写的

## 快速开始

```bash
cd mcp-imagegen

node src/cli.js doctor            # 检查 Chrome、CDP 端口、目录
node src/cli.js login jimeng      # 打开登录页，输出二维码截图路径，扫码后自动继续
node src/cli.js generate jimeng "一只戴墨镜的柴犬，赛博朋克霓虹街头"
```

生成的文件在 `~/.imagegen-mcp/images/`，登录态在 `~/.imagegen-mcp/chrome-profile/`。

## 接进 DeepSeek Harness

`bundle/` 里是一个只做配置的 MCP 插件，装一次以后每个会话都有 `mcp__imagegen__*` 工具：

```
Plugins → Add plugin → 选择 mcp-imagegen/bundle
```

或者命令行装：

```bash
dsh plugin add /绝对路径/mcp-imagegen/bundle
```

装完在 `image_status` 里能看到引擎和登录状态。

> bundle 里的 `cordis.patch.yml` 写死了 node 路径和项目路径，换机器要改这两行。

## 三个工具

| 工具 | 说明 |
| --- | --- |
| `image_status` | 引擎 + 各站点登录状态，生图前先看 |
| `image_login` | 打开登录页 → 返回二维码截图 → 阻塞等你扫码 |
| `image_generate` | 提示词 → 出图 → 下载原图 → 返回本地路径 |
| `image_recon` | 页面快照，适配器失效时用来修选择器 |

## 各站点现状

| provider | 登录方式 | 状态 |
| --- | --- | --- |
| `jimeng` | 抖音扫码 | **已跑通**：Seedream 5.5，约 35s（含去水印），原图 1296×1728 起 |
| `minimax` | 微信 / 手机 | 登录与提交已跑通，接口返回 2400008「贝壳不足」：`totalCredits: 0`，充值后即可出图 |
| `nanobanana` | Google 账号 | **已跑通**：约 29s，下载原图 2816×1536；导出的全尺寸图本身没有水印 |
| `openai` | Google 账号 | **已跑通**：约 30s，1448×1086 webp；ChatGPT 出图无可见水印 |

## 实现要点

- **登录态**：Chrome 用持久化 `--user-data-dir`，cookie 存在磁盘上，重启不用重扫。`isLoggedIn` 查的是
  httpOnly 的 `sessionid`（`document.cookie` 看不到），所以必须走 CDP 的 `Network.getCookies`，并且要传
  origin——页面停在 `about:blank` 时取不到目标站点的 cookie。
- **输入**：即梦用 TipTap/ProseMirror，MiniMax 用 Slate，直接改 `.value` 不会被 React 认到。普通 input/textarea
  走 `Input.insertText`；contenteditable 必须先真实鼠标点击聚焦，再逐字符发 `Input.dispatchKeyEvent`，否则
  字画上去了、编辑器状态还是空的（见下方「富文本编辑器」）。
- **取原图**：结果区里只有 360px 的签名缩略图（`~tplv-...resize_mark:360:360`，改尺寸会 403）。原图只能
  通过详情页的「下载」按钮拿到，所以用 `Browser.setDownloadBehavior` 把浏览器下载重定向到临时目录，
  监听 `Browser.downloadProgress` 拿到落盘路径，再搬到 `images/`。
- **一次性任务**：`browser.run()` 串行化页面操作，避免两个生成请求抢同一个标签页。
- **富文本编辑器**：`Input.insertText` 会把字画在屏幕上，但 Slate 的模型仍是空的，提交按钮点了没反应也不报错。
  症状是"提示词明明在框里，点了生成什么都没发生"。
- **文件类型**：下载按钮给的文件名是 `.png`，实际内容是 JPEG；保存后用 magic bytes 纠正扩展名。
  另外免费账号生成的图右下角有「即梦AI」水印，这是站点行为，不是下载流程的问题。

## 为什么不用 Obscura

一开始就是用 Obscura 做的（它也在本机装了）。但它自研引擎的 DOM 不完整：

- `Node.prototype.cloneNode` 不存在 → 即梦的资源重试库直接抛 `b.setAttribute is not a function`，登录页白屏
- `HTMLTextAreaElement.prototype` 上没有 `value` 访问器（在更上层），React 受控输入拿不到值

这不是改几行选择器能绕过的，所以默认引擎换成真 Chrome——CDP 代码完全一样，只是换了 `--remote-debugging-port`。
想用回 Obscura 做纯抓取：`IMAGEGEN_ENGINE=obscura node src/index.js`。

另外 Obscura 的 SSRF 防护会拦掉代理的 fake-IP 网段（`198.18.0.0/15`），必须加 `--allow-private-network`，
否则所有域名都报 `SSRF blocked`。Chrome 没有这个问题。

## 图生图 / 换发型 / 换背景

`image_generate` 支持 `referenceImages`（Gemini 已验证，最多 10 张）：

```
referenceImages: ["/绝对路径/photo.png"]
prompt: "把这张证件照的发型换成三七分碎盖，保留脸型五官和白底"
```

Gemini 的隐藏上传框只有在打开「上传和工具」菜单后才存在，而且不能用 accept 值定位，
所以适配器会给图片输入框打标记，再用 CDP 的 `DOM.setFileInputFiles` 塞文件。
结果区里的参考图缩略图也是 `blob:`，靠**显示尺寸**（>=280px）和缩略图区分。

## 去水印

`image_generate` 生成后会自动跑一遍 [OpenNoMark](https://github.com/NanmiCoder/OpenNoMark)（本地 LaMa 重建）：

- 即梦：检测到右下角「即梦AI」标识并抹掉（实测 `watermark: ["removed"]`）
- Gemini / ChatGPT：导出的是干净文件，OpenNoMark 报 `no_watermark`，返回 `watermark: ["none found"]`
- 想保留水印：传 `keepWatermark: true`

> OpenNoMark 是 **CC BY-NC-SA 4.0（禁止商用）**。商业用途请换 IOPaint + LaMa（Apache-2.0）。
> 另外：删掉 AI 标识后对外发布，合规责任在使用者。

## 排错

| 现象 | 处理 |
| --- | --- |
| `COMPOSER_NOT_READY` | 页面改版或积分不足；跑 `image_recon` 看现场 |
| `NO_TILE` / `NO_IMAGE` | 结果区选择器失效；看 `image_recon` 里的 `resultImages` |
| `NOT_LOGGED_IN` | 登录过期，重新 `image_login` |
| Chrome 起不来 | `node src/cli.js doctor`；端口被占就设 `IMAGEGEN_CDP_PORT` |
| Google / ChatGPT 掉登录 | 用同一 profile 开一次可见窗口登录：关掉无头实例后执行 `/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --user-data-dir="$HOME/.imagegen-mcp/chrome-profile"` |
| 去水印报错 | `opennomark --version` 检查 CLI；路径可用 `OPENNOMARK_BIN` 覆盖 |
| 图片只有 360px | 说明下载按钮没点到，走了缩略图兜底 |

## 目录

```
src/
  cdp.js        零依赖 CDP 客户端 + Page 操作（点击/输入/截图/等待）
  browser.js    起浏览器、管标签页、接下载
  mcp.js        MCP stdio 协议
  index.js      工具定义与入口
  cli.js        终端调试入口
  ctl.mjs       连到已开的浏览器上逐步操作（修适配器用）
  providers/    jimeng.js / minimax.js / nanobanana.js
bundle/         DSH MCP 插件（只含配置）
```
