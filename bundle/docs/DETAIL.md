# 本地生图 MCP

把「即梦 / MiniMax 海螺 / Nano Banana」的网页版变成 agent 能直接调用的工具。

## 它解决的问题

这三家都只对开发者开放付费 API，普通账号的额度在网页里。这个服务用你本机已登录的 Chrome 去操作网页，
再把结果下载到本地，所以：

- 不需要任何 API key，用的是你自己的账号额度/会员
- 不需要你打开浏览器点来点去，`image_generate` 一句话出图
- 登录态存在 `~/.imagegen-mcp/chrome-profile`，扫码一次可以管很久

## 工具

| 工具 | 作用 |
| --- | --- |
| `image_status` | 看引擎和每个站点是否已登录 |
| `image_login` | 打开登录页，返回二维码截图路径，等你扫码 |
| `image_generate` | 输入提示词，出图并保存到 `~/.imagegen-mcp/images` |
| `image_recon` | 页面结构变了时的诊断快照 |

## 登录一次

第一次用某个站点，先让 agent 调 `image_login`，它会返回一张二维码截图；用手机扫码后调用会自动返回成功。
登录态保存在持久化的 Chrome profile 里，之后重启也不用再扫。

## 为什么不直接用 Obscura

Obscura 的优势是轻量，但它的 DOM 实现不完整：`Node.prototype.cloneNode`、`HTMLTextAreaElement.prototype.value`
这类真浏览器必备的接口缺失，即梦的 React 应用在登录页就抛 `b.setAttribute is not a function` 直接崩。
本服务默认用真 Chrome（同样走 CDP，代码一致）；需要时可用 `IMAGEGEN_ENGINE=obscura` 切回去做纯抓取。

## 失效怎么办

网页改版会让选择器失效。症状是 `COMPOSER_NOT_READY` 或 `NO_IMAGE`。这时调用 `image_recon` 拿现场快照，
再按快照更新 `src/providers/<站点>.js` 里的选择器即可。
