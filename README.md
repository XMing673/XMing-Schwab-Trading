# Schwab Terminal on Cloudflare

在 TradingView 图表上用 Schwab API 看行情和交易，整套部署在 Cloudflare Workers 上，不需要本地常驻程序。

基于 [invmy/Schwab-trading-terminal](https://github.com/invmy/Schwab-trading-terminal)（GPL-3.0）：前端适配器 `public/Adapter.js` 来自原项目并做了修正，后端用 TypeScript 重写。本项目同样以 GPL-3.0 发布，与 Schwab、TradingView 均无关联。

> 这是一个能动真实资金的程序。默认是只读模式，请先确认一切正常再打开下单。

## 组成

| 部分 | 位置 | 说明 |
|---|---|---|
| Worker 入口 | `src/index.ts` | 登录、路由、安全响应头、图表库转发 |
| 网关（Durable Object） | `src/gateway.ts` | Schwab 令牌、API 转发、推送调度，固定在美东 |
| 行情流 | `src/streamer.ts` | 唯一一条到 Schwab 的 WebSocket，分发给所有浏览器 |
| 图表存储 | `src/storage.ts` | 布局、模板、画线，存在 Durable Object 自带的 SQLite 里 |
| MCP | `src/mcp.ts` | 给 bot 用的工具接口 |
| 推送 | `src/webpush.ts`、`src/activity.ts` | Web Push 加密与成交消息 |
| 前端 | `public/` | 页面、适配器、主屏应用清单、后台接收脚本 |

## 部署

需要：Cloudflare 账号、Schwab 开发者应用（Trader API - Individual）、Node 20 以上。

1. 安装依赖并登录 Cloudflare。

   ```bash
   npm install
   ```

   ```bash
   npx wrangler login
   ```

2. 设置密钥。每条命令会提示输入值。

   ```bash
   npx wrangler secret put SCHWAB_CLIENT_ID
   ```

   ```bash
   npx wrangler secret put SCHWAB_CLIENT_SECRET
   ```

   ```bash
   npx wrangler secret put ACCESS_PASSWORD
   ```

   `ACCESS_PASSWORD` 是打开网页时的登录密码，至少 12 位。没有设置这三项时，站点只会显示“配置未完成”。

3. 发布。

   ```bash
   npx wrangler deploy
   ```

4. 在 [Schwab 开发者后台](https://developer.schwab.com/) 把应用的回调地址改成 `https://<你的域名>/oauth/callback`，必须和实际访问的域名完全一致。
5. 打开站点，输入密码，点“登录 Schwab”完成授权。
6. 确认行情、持仓、订单都正常后，把 `wrangler.jsonc` 里的 `ONLY_READ` 改成 `"false"` 并重新发布，才能下单。

中国大陆无法访问 `workers.dev` 域名，需要在 Cloudflare 里给 Worker 绑定自己的域名。建议再套一层 Cloudflare Access 作为第二道门。

## 配置项

在 `wrangler.jsonc` 的 `vars` 里修改，改完重新发布。

| 名称 | 默认 | 作用 |
|---|---|---|
| `ONLY_READ` | `true` | `false` 时允许下单、改单、撤单 |
| `MCP_ALLOW_TRADING` | `false` | `true` 时向 MCP 客户端开放下单工具，同时要求 `ONLY_READ=false` |
| `TV_LIBRARY_ORIGIN` | TradingView 官方演示站 | 图表库的来源，见下文 |
| `PUSH_WINDOW` | `market` | 后台保持 Schwab 连接的时段；`always` 为全天 |
| `WS_URL` | 空 | 覆盖 Schwab 返回的行情 WebSocket 地址 |

密钥：`SCHWAB_CLIENT_ID`、`SCHWAB_CLIENT_SECRET`、`ACCESS_PASSWORD`，以及可选的 `MCP_TOKEN`。

## 图表库

仓库里不包含 TradingView 的图表库。`/charting_library/` 下的请求按这个顺序处理：

1. 如果 `public/charting_library/` 里有文件，直接用它。
2. 否则从 `TV_LIBRARY_ORIGIN` 取回并转发，浏览器只和你自己的域名通信。

默认的来源是 TradingView 的官方演示站，这和原项目的做法一致，只是去掉了中间的第三方站点。演示站不是授权的分发渠道：库的版本会随它变动，TradingView 也可以随时停止这种用法。如果你有 TradingView 授权的 Trading Platform 库，把它放进 `public/charting_library/` 并把 `TV_LIBRARY_ORIGIN` 设为空字符串。

图表库运行在一个 iframe 里。它默认用 `blob:` 地址创建这个 iframe，而 Safari 以及 iOS 上的所有浏览器不会给 `blob:` 页面发出的请求带上登录 Cookie，结果是图表库自己的文件全部被拒绝、页面空白。所以这里开启了库的 `iframe_loading_same_origin` 选项，改为从 `charting_library/sameorigin.html` 加载。自备图表库时，这个文件也要在。

## iPhone 主屏应用与成交推送

1. 用 Safari 打开站点，点“分享 → 添加到主屏幕”。
2. 从主屏幕打开，登录后点屏幕底部状态栏里的“设置”（电脑上在图表顶栏最右侧）。
3. 在“成交通知”一行点“开启”，同意系统的通知授权。会立刻收到一条测试通知。

需要 iOS 16.4 或更高版本，并且必须从主屏幕打开，Safari 标签页里不能订阅推送。

推送的内容：订单成交、订单被拒，以及 Schwab 授权到期前 24 小时内的续期提醒。

只要有设备开启了通知，网关就会在美东时间工作日 07:00–20:00 自己保持与 Schwab 的连接，应用关着也能收到。这段时间 Durable Object 会一直在内存里；按 Cloudflare 的计费口径，每天约 6,000 GB-s，在免费额度（每天 13,000 GB-s）以内。连接断开重连的间隙里发生的成交不会补发。

## 显示不出来时

图表 20 秒内没有加载出来时，页面会给出提示和几行诊断信息，不会一直停在空白。平时这些信息在“设置 → 诊断信息”里：浏览器版本、窗口和屏幕尺寸、系统为状态栏和底部横条保留的边距，以及图表库的文件有没有取到。手机和平板上没有控制台，遇到问题时把这几行发出来最省事。

## MCP

给 bot 用的接口在 `/mcp`，使用 Streamable HTTP。设置一个至少 32 位的令牌后才会启用：

```bash
openssl rand -hex 32
```

```bash
npx wrangler secret put MCP_TOKEN
```

客户端配置里填地址 `https://<你的域名>/mcp`，并带上请求头 `Authorization: Bearer <令牌>`。同时兼容 2026-07-28 的无会话协议和更早的 `initialize` 握手协议。只支持令牌鉴权，要求 OAuth 登录的客户端接不上。

查询工具：`get_status`、`list_accounts`、`get_account`、`get_orders`、`get_order`、`get_quotes`、`get_price_history`、`search_instruments`、`get_option_expirations`、`get_option_chain`、`get_market_hours`。

下单工具 `place_order`、`replace_order`、`cancel_order` 默认不存在，只有 `ONLY_READ=false` 且 `MCP_ALLOW_TRADING=true` 时才会出现。打开之前请想清楚：拿到令牌的程序可以直接用真实资金下单，没有人工确认这一步。

## 安全设计

- 整个站点（包括静态文件和图表库）都在登录之后，只有主屏应用安装所需的清单、图标和后台脚本是公开的。
- 登录密码错误 5 次后，该 IP 要等 15 分钟。
- 会话是签名的 HttpOnly Cookie，有效期 7 天；修改密码会让所有会话失效。
- 所有写请求都检查来源，其他网站无法借你的登录状态下单。
- 响应头限制页面只能连接自己的域名，页面里的脚本没法把账户数据发到别处。
- Schwab 的密钥和令牌只存在于 Worker 密钥和 Durable Object 里，不会发给浏览器。

## 本地运行与测试

不需要 Schwab 账号，用内置的模拟服务跑完整流程：

```bash
npm run dev:mock
```

然后打开 `http://127.0.0.1:8787`，密码是 `local dev password`。

```bash
npm test
```

测试会在本机启动真实的 Worker 和 Durable Object，对接模拟的 Schwab 接口、行情流和推送服务。对接真实 Schwab 做本地开发时，把 `.dev.vars.example` 复制为 `.dev.vars` 填好，再运行 `npm run dev`。

## 相对原项目的改动

后端：

- 用 Workers + Durable Object 重写，令牌存在 Durable Object 里，不再需要 Go、Caddy 和本地证书。
- 增加登录、来源检查和 OAuth `state` 校验。原后端没有任何鉴权。
- 回调地址从根路径改为 `/oauth/callback`。
- 行情真正广播给每个标签页。原实现里多个标签页会互相抢消息。
- Schwab 断线重连后恢复全部订阅。原实现不记录前端使用的 `ADD` 命令，重连后行情不会恢复。
- 订阅命令在行情流登录完成前到达时会排队，不再返回 503。
- 图表布局、模板和画线存在自己的部署里，图表库经由自己的域名加载。
- 持久化缓存 Schwab 行情流连接配置（`streamerInfo`），并支持多服务批量订阅帧与内存最新行情快照秒推，降低首屏及切页延迟。

前端（`public/Adapter.js`、`public/app.js`）：

- 修正 `subscribeBars` 未向后端发起行情订阅、日/周/月线按浏览器本地时区取整导致非美东时区时间戳倒退而冻结实时 K 线的问题；新部署默认展示 1 分钟扩展时段实时 K 线。
- 补全 `getQuotes` 批量拉取与实时增量合并，自选列表、期权链与持仓浮动盈亏均可直接实时跳动。
- 移除 `onReady`（3 秒）、`broker`（1 秒）等硬编码等待，改为状态检查、图表库加载与 SSE 连接并行启动。
- 移除隐藏右侧实时价格标签、强制均价横线与稀疏 K 线等异常图表特性，统一汉化/规范化账户面板列头并在顶栏展示实时连接状态。
- 修正订单状态推送处理、多代码引用计数批量退订、平仓下单及页面后台恢复刷新逻辑。

## 尚未在真实环境验证

部署后在 Mac 的 Chrome 上对接真实 Schwab 是正常的。以下部分只在模拟环境里测过，请逐项确认：

- 成交和订单被拒推送所依赖的真实消息格式，要有一笔真实成交才能确认。
- iPhone 和 iPad 上的主屏安装、推送送达，以及主屏应用里跳转 Schwab 登录再返回的流程。
- Safari 下的显示：在 Mac 的 Safari 27.3 上用模拟后端确认过，iOS 和 iPadOS 真机没有测过。手机和平板的布局只在模拟尺寸下看过。
