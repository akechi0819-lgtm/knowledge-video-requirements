# 讲界会员服务 · 支付宝 AI 网页应用收款交接

日期：2026-12-02（最终状态）。范围：代码集成（EPay→支付宝官方「AI 网页应用收款」alipay.trade.page.pay）已完成并通过沙箱验收；**支付宝侧签约已生效、生产应用已上线（APPID 2021007129614164）**；部署流水线适配与生产切换 runbook 已交付。**生产部署由队友照 [`PAYMENT-ALIPAY-PRODUCTION-RUNBOOK.md`](PAYMENT-ALIPAY-PRODUCTION-RUNBOOK.md) 执行，尚未执行；真实收款验收待完成。** 客户端零改动。

## 2026-12-02 开通完成（实际证据，非自报）

- **签约：已生效（SIGNED_EFFECTIVE）。** 2026-12-01 用户切换网络后，主对话经 Skill 实际查询确认签约已生效；登录与授权范围（scope + MCC）校验通过。MCC 在线工具（A0003_B0112）。
- **应用：已创建并上线（ON_LINE）。** 2026-12-02 用 Terry 提供的应用公钥完成：应用创建（APPID **2021007129614164**，名称 OpenApp_660433_l2q7，WEBAPP 类型）→ 公钥确认页扫码确认（RSA2）→ 提审 → 复核为已上线。支付宝公钥已导出至本机 `C:/Users/Terry/.config/2021007129614164-alipayPublicKey.keytext`（供生产 env `ALIPAY_PUBLIC_KEY` 使用，不入库）。
- **Alipay Skill 收口：** onboarding closeout 已渲染并送达，结论「支付产品-产品开通已完成」（签约已生效 + 应用已上线且配置完整）。
- **环境备注（排障记录）：** 本机 Git Bash (MSYS) 在子进程 argv 中出现字面 `[]` 时确定性崩溃（0xC0000005），`app create-from-snapshot` 契约固定传 `--previous-candidates-json []` 会触发；绕行方式为在 bash 内部构造该字符串后直接调用 Skill 登记脚本 `app.sh`（未改动任何脚本/契约）。后续 Windows 侧复用该经验即可。
- **网络阻断已解除：** 原 WLAN 对 opengw.alipay.com / openapi.alipay.com 的 443 透明拦截，用户切换网络后 MCC/签约/应用查询全部成功。
- **代码与测试：** 主对话实际复跑 `npm test` 22/22 通过；alipay.mjs / payment-http.mjs 安全校验逐项核验合格；沙箱配置已 gitignore 且未跟踪。
- **发布状态：** 分支已推送，PR #27 OPEN 且 MERGEABLE。**合入唯一剩余先决：队友完成 runbook §1-3 服务器准备**（生产 APPID 与支付宝公钥已就绪，私钥由队友直写服务器 env）。

## 改动文件清单

| 文件 | 变更 |
|---|---|
| `alipay.mjs` | 新增。官方 alipay-sdk v4.14.0 适配器：`readAlipayConfig`（生产 env / 沙箱文件双通道加载）、`alipayPagePayForm`（pageExec 本地签名 auto-submit 表单）、`verifyAlipayNotify`（checkNotifySignV2）、`queryAlipayOrder`、`refundAlipayOrder`、`queryAlipayRefund`、`closeAlipayOrder` |
| `epay.mjs` | 删除（git 可回滚） |
| `payment-http.mjs` | 重写支付路由：`POST /api/payments/alipay/notify`（仅 POST 表单）、`GET /payment/checkout/:id`（渲染自动提交表单页）、`GET /payment/return`（中性状态页）。订单响应结构不变（`qrCode:null`，`payUrl` 指向本服务 checkout 路由） |
| `payment-orders.mjs` | 仅 provider `'epay'`→`'alipay'`；状态机、幂等履约、周卡签发未动 |
| `server.mjs` | 注入改为 `readAlipayConfig(process.env,{baseUrl,pathPrefix})` |
| `payment-integration.test.mjs` | 重写：RSA2 验签、金额/app_id/状态校验、通知幂等重放、主动查单兜底与节流、退款/退款查询/关闭、配置加载边界 |
| `test.mjs` | 临时目录启动测试的拷贝清单 `epay.mjs`→`alipay.mjs` |
| `package.json` / `package-lock.json` | 新增依赖 `alipay-sdk@4.14.0` |
| `.gitignore` | 增加 `/.alipay-sandbox.json`、`/.alipay-sandbox.*`（沙箱配置防提交） |
| `README.md` | 周卡支付段落由 EPay 文档改为支付宝文档 |
| `.github/workflows/deploy-membership.yml` | 部署适配：触发 paths 与打包清单 `epay.mjs`→`alipay.mjs` |
| `scripts/membership/jiangjie-deploy-membership.py` | 部署适配：SOURCES 清单 `epay.mjs`→`alipay.mjs`（服务器安装副本需管理员同步更新，见 runbook §2） |
| `scripts/jiangjie-preview.nginx.conf` | 部署适配：嵌套 location 通知路径 `api/payments/epay/notify`→`api/payments/alipay/notify` |
| `PAYMENT-ALIPAY-PRODUCTION-RUNBOOK.md` | 新增。生产切换 runbook：队友执行步骤、真实收款验收清单、回滚预案、黑客松提交检查单 |

客户端 `dsh-workbench-fix/dsh-base/packages/bohack-blueprint/lib/membership.js` 零改动：`POST /api/orders`（plan=weekly_6）与 `GET /api/orders/:id` 响应结构保持一致。

## 生产环境变量清单

| 变量 | 说明 |
|---|---|
| `ALIPAY_APP_ID` | 生产应用 APPID（必填） |
| `ALIPAY_PRIVATE_KEY` | 生产应用私钥，PKCS#1（Node SDK 要求，必填；仅服务端注入，不入仓库） |
| `ALIPAY_PUBLIC_KEY` | 支付宝公钥（公钥模式，必填） |
| `ALIPAY_GATEWAY` | 默认 `https://openapi.alipay.com/gateway.do`，一般无需设置 |
| `ALIPAY_NOTIFY_URL` | 可选，默认公网站点 + 服务前缀 + `/api/payments/alipay/notify` |
| `ALIPAY_RETURN_URL` | 可选，默认公网站点 + 服务前缀 + `/payment/return` |

三项必填缺任一项 → 配置为 null → `purchaseAvailable:false`，创建订单返回 `503 payment_unconfigured`。

已就绪的取值：`ALIPAY_APP_ID=2021007129614164`；`ALIPAY_PUBLIC_KEY` 取本机 `C:/Users/Terry/.config/2021007129614164-alipayPublicKey.keytext` 内容（由 Terry 转给队友写入）；`ALIPAY_PRIVATE_KEY` 仅由 Terry 经安全渠道交队友在服务器直写，绝不经过聊天、仓库、日志或 shell 历史。

沙箱模式：`ALIPAY_SANDBOX=true` 且项目根存在 `.alipay-sandbox.json`（由支付宝 Skill `sandbox ensure` 生成并后置校验，已 gitignore，不入库）。沙箱网关固定 `https://openapi-sandbox.dl.alipaydev.com/gateway.do`；生产 env 凭据优先于沙箱文件。沙箱应用 APPID：9021000173634490。

## 沙箱状态与验收证据

- 沙箱配置：READY（Skill 创建 + 后置校验通过；加载器直接从项目根 `.alipay-sandbox.json` 读取 `appIds[0].appPrivatePkcsKey`，模块相对定位，不依赖 cwd）。
- 测试：`npm test` 22/22 通过（含支付集成 7 项子测试），并经 Skill 工程检查登记 `PROJECT_CHECK=passed`。
- 真实启动：`PORT=8787 MEMBER_HOST=127.0.0.1 BETTER_AUTH_URL=http://127.0.0.1:8787 BETTER_AUTH_SECRET=<本地随机≥32位> ALIPAY_SANDBOX=true npm start`。
- 浏览器验收：注册 → `POST /api/orders` 返回 `payUrl` → 打开 `/payment/checkout/:id` 自动提交签名表单 → 真实沙箱收银台 `excashier-sandbox.dl.alipaydev.com`（商品「讲界 6 元周卡（7 天）」、6.00 元、收款方正确）→ `GET /payment/return` 无参访问渲染中性页「支付结果处理中」。DOM 快照确认渲染（应用内浏览器截图视口不可用，无视觉截图）。
- 主动查单兜底：`GET /api/orders/:id` 对真实沙箱网关执行 `alipay.trade.query`，未付款订单正确返回 pending，5 秒节流保留。
- 本地收不到公网异步通知属预期，不判失败；履约以验签通知或可信主动查单为准，回跳参数永不作为支付依据。
- 沙箱付款体验：待用户自愿完成（付款入口与指引已交付）。

## 生产配置清单（仅变量名，值不入本文件）

生产 env 文件 `/etc/jiangjie-membership-beta/service.env`（0600，队友在服务器直接编辑）：

- 新增：`ALIPAY_APP_ID`、`ALIPAY_PRIVATE_KEY`（PKCS#1 单行，**绝不经过聊天/仓库/日志**）、`ALIPAY_PUBLIC_KEY`（开通阶段导出的支付宝公钥）、`ALIPAY_GATEWAY=https://openapi.alipay.com/gateway.do`。
- 保留：`BETTER_AUTH_URL=https://jiangjie.gingers.cloud/desktop-membership`、`MEMBER_PATH_PREFIX=/desktop-membership`、`BETTER_AUTH_SECRET`、`MEMBER_DATABASE`、`MEMBER_CHAT_*`、`MEMBER_TTS_*`、计价类 `MEMBER_*`。
- 删除：`EPAY_API_URL`、`EPAY_PID`、`EPAY_KEY`、`EPAY_MODE`、`EPAY_PAY_TYPE`、`EPAY_NOTIFY_URL`、`EPAY_RETURN_URL`（旧值留存于服务器备份文件供回滚）。
- 无需设置 `ALIPAY_NOTIFY_URL`/`ALIPAY_RETURN_URL`：默认推导为 `https://jiangjie.gingers.cloud/desktop-membership/api/payments/alipay/notify` 与 `.../payment/return`。反代须放行通知路径的 POST（runbook §5.1 含探测命令）。
- 确认 `ALIPAY_SANDBOX` 未设置、运行时无 `.alipay-sandbox.json`。

## 验收结果（生产）

截至 2026-12-01，生产各项**均未验证**，逐项判据与取证命令见 runbook §6：

| 项 | 结果 |
|---|---|
| 签约生效 / 应用上线确认 | **签约已生效 + 应用已上线（2026-12-02 实查）**：APPID 2021007129614164，支付宝公钥已导出本机 |
| A 服务健康 | 待验证 |
| B 收款可用（purchaseAvailable:true） | 待验证 |
| C 下单返回真实生产收银台 | 待验证 |
| D Terry 真实 6 元支付 → fulfilled → 周卡 active（客户端可见） | 待验证 |
| E 通知验签或查单兜底证据 | 待验证 |
| F 回跳页渲染 | 待验证 |

已完成的验证（非生产）：`npm test` 22/22（含支付集成 7 项）；部署程序单测 3/3（Linux/WSL）；沙箱浏览器验收与主动查单兜底（见上节）。

## 剩余待办

1. **队友（服务器，先决，唯一剩余阻塞项）**：按 [`TEAMMATE-DEPLOY-EXECUTION.md`](TEAMMATE-DEPLOY-EXECUTION.md)（自包含一次性执行单，2026-12-02 交付，可直接发给队友的 Agent）完成 runbook §1 依赖更新（`npm ci`，字节级一致 manifest）→ §2 管理员更新 `/usr/local/sbin/jiangjie-deploy-membership` → §3 写入生产 env：`ALIPAY_APP_ID=2021007129614164`、`ALIPAY_PUBLIC_KEY`（值来自 `C:/Users/Terry/.config/2021007129614164-alipayPublicKey.keytext`，由 Terry 转交）、`ALIPAY_PRIVATE_KEY`（PKCS#1，Terry 走安全渠道给队友，**绝不经过聊天**）、`ALIPAY_GATEWAY=https://openapi.alipay.com/gateway.do`；删除全部 `EPAY_*`。
2. **Terry**：把应用私钥与支付宝公钥安全转给队友；确定评委邀请码数量。§1-3 完成确认后立即合入 PR #27。
3. **合入后**：CI 自动部署 → runbook §5 反代 POST 放行检查与服务健康 → §6 Terry 真实 6 元支付验收并回填上表。
4. **黑客松（12.09 23:59 截止）**：按 runbook §8 生成并发放评委一次性邀请码（方案已于 2026-12-01 确认）、复核官网下载入口、准备演示材料；建议 12.07 前完成验收留缓冲。
5. 异常时按 runbook §7 回滚（服务器准备先于 revert 合入）；回滚后 pending 支付宝订单逐单退款或人工闭环。