# imagegen-mcp 交接文档

> 给接手者（Antigravity / 任何 agent）的上下文。写于 2026-11-24，作者：上一轮 agent。
> 目标读者不需要读过之前的对话，读完这份就能继续干活。

---

## 1. 这是什么

一个本地 MCP 服务，让 agent 直接用**用户已登录的网页账号**生图，不花 API key 的钱。

- 用本机 Chrome + CDP 驱动网页，模拟真人操作（点按钮、敲字、上传图）
- 生成后自动下载原图，并自动去掉站点角标
- 通过 DSH 的 MCP 插件接进对话，工具名 `mcp__imagegen__*`

支持的站点：**即梦 AI（可用）**、**Gemini（需重新登录）**、**ChatGPT（需重新登录）**。
MiniMax 已按用户要求移除（账号 0 贝壳，点生成就跳付费墙）。

---

## 2. 目录与职责

```
/Users/zlearn/Documents/ChatGPT/AI自媒体/mcp-imagegen/
├── src/
│   ├── index.js        MCP 入口：4 个工具、provider 注册表、去水印步骤
│   ├── mcp.js          手写的 MCP stdio 协议（零依赖）
│   ├── cdp.js          手写的 CDP 客户端 + Page 操作（点击/输入/截图/等元素）
│   ├── browser.js      起 Chrome、管标签页、接下载、Pillow 后处理
│   ├── cli.js          终端入口：doctor / login / recon / generate
│   ├── ctl.mjs         连到已开浏览器逐步操作，修适配器时用
│   └── providers/
│       ├── jimeng.js     即梦（最完整：计数、模型、参考图、下载原图）
│       ├── nanobanana.js Gemini
│       └── openai.js     ChatGPT
├── bundle/             DSH MCP 插件（只含配置，已安装为 @local/imagegen-mcp）
├── output/             测试产物
└── README.md           面向用户的使用说明
```

零依赖：不跑 `npm install`。Node ≥ 20 自带 WebSocket，CDP 和 MCP 都是手写的。

---

## 3. 当前状态（交接时刻）

| provider | 登录 | 文生图 | 参考图 | 去水印 | 备注 |
|---|---|---|---|---|---|
| `jimeng` | ✅ | ✅ 31–40s | ✅ 实测跑通 | ✅ `removed` | 最完整，默认出 1 张（可 1–8） |
| `nanobanana` | ✅ | ✅ ~29s | ✅ 实测跑通（23s 出图） | `none found` | Gemini 全尺寸导出本身无水印；多图上传兼容完成检测 |
| `openai` | ✅ | ✅ ~30s | ✅ 实测跑通（19s 出图，总 ~41s） | 无可见水印 | 串行上传兼容多张参考图，识别 `data:` 预览不再空等 120s |
| `minimax` | — | 已移除 | — | — | 账号 `totalCredits: 0` |

**为什么 Google 两个掉了登录**：上一轮用 `pkill -TERM` 强杀 Chrome，cookie 数据库被写坏，Chrome 下次启动重建了空库。
已修：`Browser.close()` 现在先发 CDP `Browser.close` 再退出。**不要再 pkill 这个 Chrome**。

---

## 4. 数据流

```
agent 说"生一张图"
  → mcp__imagegen__image_generate({prompt, provider, count, referenceImages, ...})
  → providers/<site>.js generate(page, options)
      1. 打开站点首页（每次重新导航，不复用旧会话）
      2. 上传参考图（可选）
      3. 填提示词（各站点方式不同，见第 6 节）
      4. 点提交
      5. 轮询新出现的图片元素，按显示尺寸过滤掉缩略图
      6. 下载（即梦/Gemini 用站点自带下载按钮；ChatGPT 是 blob: 走页面内 fetch）
  → index.js: stripWatermark(file)  ← 调 ~/.local/bin/opennomark
  → 返回本地绝对路径
```

---

## 5. 环境依赖（都在用户这台 Mac 上，已装好）

| 依赖 | 位置 / 说明 |
|---|---|
| Node | `/opt/homebrew/opt/node@22/bin/node`（bundle 里写死的路径） |
| Chrome | `/Applications/Google Chrome.app`，版本 158 |
| Pillow | 系统 `python3` 已装（裁切/补色块用），可用 `IMAGEGEN_PYTHON` 覆盖 |
| OpenNoMark | `~/.local/bin/opennomark`（uv tool 装的，CC BY-NC-SA，**禁止商用**） |
| DSH bundle | `@local/imagegen-mcp`，配置在 `bundle/cordis.patch.yml` |

Chrome 的 profile（登录态都在这里）：`~/.imagegen-mcp/chrome-profile`
下载暂存：`~/.imagegen-mcp/downloads`　日志：`~/.imagegen-mcp/logs`

---

## 6. 各站点的坑（这是最值钱的部分）

### 输入框三种基因，三种打法

| 站点 | 编辑器 | 正确的输入方式 |
|---|---|---|
| 即梦 | TipTap / ProseMirror | `Input.insertText`（先真实点击聚焦） |
| Gemini | Quill（`rich-textarea` 内） | `document.execCommand('insertText')` |
| ChatGPT | ProseMirror | 逐字符 `Input.dispatchKeyEvent`（char） |

**共同点**：`el.value = x` 一律无效；`Input.insertText` 对 Slate/Quill 会出现"字画上去了但模型是空的"，
表现为**点了生成毫无反应、也不报错**。判断依据是编辑器 innerText 有字但接口没请求。

### 即梦

- 图片工作区 URL：`/ai-tool/generate?entry=seedream55&type=image`
- 模型芯片：`[aria-label="模型"]`，读它能确认是 Seedream 5.5
- 生成数量：点 `[aria-label^="选择生成数量"]` → 弹层是 `.lv-radio-group` 里的
  `input[value="N"]`（1–8），点它的 `closest('label')` 才算数
- 参考图：**没有常驻 file input**，「上传参考」按钮会开系统文件框（驱动不了）。
  解法是构造 `DataTransfer` + `File`，在编辑器上派发 `paste` 事件
- 下载：结果区只有 360px 签名缩略图（改尺寸 403）。原图必须点详情页的「下载」按钮，
  用 `Browser.setDownloadBehavior` 接住，监听 `Browser.downloadProgress` 拿落盘路径
- 水印：右下角「即梦AI」logo，占底部 3.3–4.8%

### Gemini

- 输入框 `.ql-editor`；发送按钮 `button[aria-label="发送"]`（有字才出现），要**真实鼠标点击**
- 参考图：点「上传和工具」后 DOM 才出现 3 个 `input[type=file]`，其中 accept 含 `image` 的那个
  需要先打 `data-*` 标记，再用 CDP `DOM.setFileInputFiles` 塞文件
- 结果图是 `blob:` 且 **CSP 禁止跨上下文 fetch**（`fetch(blob:)` 直接 Failed to fetch）。
  用站点自带「下载完整尺寸的图片」按钮，拿到的是 2816×1536 全尺寸
- 生成慢：文生图 ~30s，图生图 96s～3min，超时给 300s
- 水印：预览图有 ✦，但**全尺寸导出没有**

### ChatGPT

- 输入框 `.ProseMirror`，空态在页面中间，有对话后在底部
- 发送 `button[aria-label="发送"]`
- 参考图：隐藏的 `input[type=file][accept^="image/"]`（`_r_11_`）为单文件输入（`multiple=false`），逐张调用 `DOM.setFileInputFiles` 可连续追加多张参考图；上传预览在 `form` 内渲染为 `data:image/...`（不是 `blob:`），等待时检查 `form` 内无 spinner 且已加载图片数增加；生成结果仍在对话区以 `blob:` 出现且 `alt="已生成图像 1"`（用户附件缩略图 `dw=78` 且 `alt="用户附件"`）
- 结果图是 `blob:`，但页面内 fetch 可用，直接转 base64 落盘
- 会话 cookie 是**分片**的：`__Secure-next-auth.session-token.0/.1`，按精确名匹配会漏
- 出图无可见水印

---

## 7. 已踩过并修好的坑

1. **Obscura 引擎跑不了这些站点**：它自研的 DOM 缺 `Node.prototype.cloneNode`、
   `HTMLTextAreaElement.prototype` 上没有 `value` 访问器，即梦登录页直接抛
   `b.setAttribute is not a function`。所以引擎换成真 Chrome（`IMAGEGEN_ENGINE=obscura` 仍可切回，但只适合纯抓取）。
   另外 Obscura 的 SSRF 防护会拦代理的 fake-IP 网段（198.18.0.0/15），要加 `--allow-private-network`。
2. **登录态怎么判**：`document.cookie` 看不到 httpOnly 的 sessionid，
   必须用 CDP `Network.getCookies` 并按 origin 查询（页面停在 about:blank 时按当前页取是空的）。
3. **OpenNoMark 的 tokenizers wheel 缺 .so**（`No module named 'tokenizers.tokenizers'`）：
   `uv pip install --python <tool venv>/bin/python --force-reinstall tokenizers==0.23.3` 修好。
4. **OpenNoMark 对无水印图返回 skipped**，最早被当成失败；现在区分 `removed` / `none found` / 真错误。
5. **关闭 Chrome 一定要优雅**（见第 3 节）。
6. **长连接会断**：空闲几小时后 CDP WebSocket 会掉，`ensureBrowserCdp` 里带健康探测和重连；
   标签页丢了会重建。

---

## 8. 怎么跑、怎么测

```bash
cd mcp-imagegen

node src/cli.js doctor                      # 体检：Chrome / CDP / 目录
node src/cli.js login jimeng                # 无头扫码登录，输出二维码截图路径
node src/cli.js generate jimeng "一只戴墨镜的柴犬"
node src/cli.js recon jimeng                # 页面结构快照，适配器失效时看现场
```

改完代码要让 DSH 重载插件（没有热更新）：

```
plugin_manager set_bundle target=@local/imagegen-mcp enabled=false
plugin_manager set_bundle target=@local/imagegen-mcp enabled=true
```

**注意**：重载会重启 MCP 进程，浏览器实例会保留（`owned=false` 时不会被关）。

已适配的客户端配置：
- **DSH**：`bundle/`（`@local/imagegen-mcp`）
- **WorkBuddy**：`~/.workbuddy/mcp.json`（WorkBuddy）与 `~/.workbuddy-ai/mcp.json`（WorkBuddy AI）
- **Codex**：`~/.codex/config.toml`（`[mcp_servers.imagegen]`，设 `startup_timeout_sec = 30`、`tool_timeout_sec = 600`）
- **Antigravity**：`~/.gemini/config/mcp_config.json`（`~/.gemini/antigravity/mcp_config.json` 软链指向该文件）

修适配器时用 `ctl` 逐步操作：

```bash
node src/ctl.mjs doctor|tabs|shot|eval|click|type|keytext|goto --tab=<url片段>
```

---

## 9. 待办（按优先级）

1. ~~**重新登录 Gemini / ChatGPT**~~（已完成：可见窗登录并通过 `Browser.close` 优雅关闭，无头实测已持久保留）。
2. ~~**验证 GPT 参考图**~~（已完成：已修复 `data:` 预览检测、逐张串行上传及用户附件过滤，无头 MCP 实测跑通）。
3. ~~**验证 Gemini 参考图**~~（已完成：已兼容多图上传完成判断与下载按钮短暂延迟等待，无头 MCP 实测跑通）。
4. **商用许可**：OpenNoMark 是 CC BY-NC-SA。用户若拿这些图做商业内容，应换成
   IOPaint + LaMa（Apache-2.0），蒙版可以写死（角标位置固定）。
5. 可选：即梦的 2K 分辨率开关（现在默认 1.5K，输出 1296×1728）。
6. 可选：Gemini 全尺寸导出本身无水印，当前每次仍会调用 `opennomark` 耗时 ~130s 返回 `none found`，确认稳定后可评估默认跳过。

---

## 10. 给接手者的几条规矩

- **不要 `pkill` 这个 Chrome**，用 `Browser.close`。
- **一个 profile 同时只能被一个 Chrome 实例占用**；要开可见窗口必须先关无头实例。
- 浏览器是**单标签页**复用的：所有 generate 都会把当前页导航到目标站点，
  所以别指望"另一个 tab 还在原位"。
- 并发调用会被 `browser.run()` 串行化，不会互相踩，但也别同时发两个生成。
- 用户明确要求：**生图过程中不允许弹出浏览器窗口**。登录可以弹一次，生图必须无头。
- 改代码后记得重启 bundle，否则跑的还是旧进程。
