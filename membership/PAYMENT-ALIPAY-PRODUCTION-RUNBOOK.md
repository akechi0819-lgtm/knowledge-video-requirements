# 讲界会员服务 · 支付宝生产切换部署 Runbook（队友执行）

更新于 2026-12-01。把生产支付渠道从 EPay 切换为支付宝官方「AI 网页应用收款」（alipay.trade.page.pay）。代码集成与沙箱验收已完成（见 [`PAYMENT-ALIPAY-HANDOFF.md`](PAYMENT-ALIPAY-HANDOFF.md)），本手册覆盖**必须由队友在服务器人工执行**的部署准备、发布、真实收款验收与回滚。

> 与工程自动化的关系：
> - 合入 `main` 后的测试、打包、投递、重启与公网冒烟由 [`.github/workflows/deploy-membership.yml`](../.github/workflows/deploy-membership.yml) 自动执行。
> - 服务器固定部署程序 [`scripts/membership/jiangjie-deploy-membership.py`](../scripts/membership/jiangjie-deploy-membership.py) 校验发布包（SHA-256、**恰好 8 个文件**、依赖清单与生产逐字节一致、Node 语法），失败自动恢复旧代码。
> - 本次切换改了依赖（新增 `alipay-sdk`）与文件清单（`epay.mjs`→`alipay.mjs`），**第 1–3 节的人工准备必须先于 PR 合入完成**，否则 CI 部署必然失败。

**红线**：生产应用私钥由队友直接在服务器写入 env 文件，绝不经过聊天、仓库、日志或 shell 历史；本手册与交接文件不含任何真实密钥值；未验证项如实标注「待验证」。

## 0. 前置确认与顺序总览

前置（由 Terry 提供证据，记录到交接文件）：

- [ ] 支付宝「AI 网页应用收款」签约已生效（商家平台确认结果）。**当前状态：待 Terry 提供。**
- [ ] 生产应用已上线（开放平台确认结果），取得生产 APPID、PKCS#1 应用私钥、支付宝公钥。**当前状态：待 Terry 提供。**

执行顺序（不可颠倒）：

| 步骤 | 执行人 | 内容 |
|---|---|---|
| 1 | 队友 | 服务器依赖更新（`npm ci`） |
| 2 | 管理员 | 更新服务器固定部署程序 |
| 3 | 队友 | 配置生产环境变量（含私钥直写） |
| 4 | Terry/队友 | 合入 PR → CI 自动部署 |
| 5 | 队友 | 反代放行检查 + 部署后验证 |
| 6 | Terry + 队友 | 真实 6 元支付验收 |

生产布局（既有约定）：运行时 `/opt/jiangjie-membership-beta`，systemd 服务 `jiangjie-membership-beta`（专用同名用户，监听 `127.0.0.1:18787`），SQLite `/var/lib/jiangjie-membership-beta/membership.sqlite`，env 文件 `/etc/jiangjie-membership-beta/service.env`（0600），Node 运行时 `/opt/jiangjie-preview/node`（≥24.15），Nginx 把 `/desktop-membership/` 转给会员服务。

## 1. 服务器依赖更新（队友）

部署程序要求发布包里的 `package.json`/`package-lock.json` 与生产已安装的**逐字节一致**。本次新增 `alipay-sdk@4.14.0`，必须先在服务器装好依赖，CI 才能投递新代码。

在服务器终端执行（仓库检出目录记为 `$REPO`，切到 PR 分支或合入后的 `main`）：

```sh
cd /opt/jiangjie-membership-beta
# 备份旧依赖清单（回滚用）
sudo cp -a package.json package.json.epay-backup
sudo cp -a package-lock.json package-lock.json.epay-backup
# 用仓库里的新清单原样覆盖（不要手工编辑）
sudo cp "$REPO/membership/package.json" "$REPO/membership/package-lock.json" .
sudo chown jiangjie-membership-beta:jiangjie-membership-beta package.json package-lock.json
# 用与 /opt/jiangjie-preview/node 同源的 npm 安装（Node ≥24.15）
sudo -u jiangjie-membership-beta npm ci
```

验证依赖就位：

```sh
cd /opt/jiangjie-membership-beta
/opt/jiangjie-preview/node --input-type=module -e "import('alipay-sdk').then(()=>console.log('alipay-sdk ok'))"
```

期望输出 `alipay-sdk ok`。此步**不重启服务**：旧 EPay 代码仍在内存中运行，新增依赖对其无影响。尽量紧接第 4 节合入执行，缩短新旧清单不一致窗口。

## 2. 更新服务器固定部署程序（管理员）

部署程序安装在 `/usr/local/sbin/jiangjie-deploy-membership`，其文件清单必须与 CI 打包清单一致（本次 `epay.mjs`→`alipay.mjs`）。

```sh
# 备份旧程序（回滚用）
sudo cp -a /usr/local/sbin/jiangjie-deploy-membership /usr/local/sbin/jiangjie-deploy-membership.epay-backup
# 从仓库安装新程序，保留原属主与权限
sudo install -o root -g root -m 0755 "$REPO/scripts/membership/jiangjie-deploy-membership.py" /usr/local/sbin/jiangjie-deploy-membership
```

安装前可在仓库检出目录跑单测确认（Linux 环境，CI 也会跑）：

```sh
python3 -m unittest discover -s "$REPO/scripts/membership"
```

期望 `OK`（3 项）。

## 3. 配置生产环境变量（队友）

用编辑器直接修改 env 文件（**不要**用 `export`/`echo` 追加私钥，避免进入 shell 历史）：

```sh
sudo cp -a /etc/jiangjie-membership-beta/service.env /etc/jiangjie-membership-beta/service.env.epay-backup
sudoedit /etc/jiangjie-membership-beta/service.env
```

### 3.1 新增（支付宝）

| 变量 | 值/来源 |
|---|---|
| `ALIPAY_APP_ID` | 生产应用 APPID（开放平台「已上线」应用） |
| `ALIPAY_PRIVATE_KEY` | 生产应用私钥，**PKCS#1 单行 base64**（无 PEM 头尾）。队友在服务器直接写入，绝不经过聊天/仓库/日志 |
| `ALIPAY_PUBLIC_KEY` | 开通阶段导出的**支付宝公钥**（公钥模式，不是应用公钥） |
| `ALIPAY_GATEWAY` | `https://openapi.alipay.com/gateway.do`（代码默认值，显式写入便于核对） |

确认 `ALIPAY_SANDBOX` **未设置**（或不为 `true`），且 `/opt/jiangjie-membership-beta` 下没有 `.alipay-sandbox.json`。三项必填缺任一项 → `purchaseAvailable:false`，下单返回 `503 payment_unconfigured`。

### 3.2 保留（既有）

| 变量 | 生产值/说明 |
|---|---|
| `BETTER_AUTH_URL` | `https://jiangjie.gingers.cloud/desktop-membership` |
| `MEMBER_PATH_PREFIX` | `/desktop-membership` |
| `BETTER_AUTH_SECRET` | 既有 ≥32 字符随机密钥，不动 |
| `MEMBER_DATABASE` | 既有持久 SQLite 路径，不动 |
| `MEMBER_CHAT_BASE_URL` / `MEMBER_CHAT_API_KEY` / `MEMBER_CHAT_MODEL` | 既有文本供应商配置，不动 |
| `MEMBER_TTS_BASE_URL` / `MEMBER_TTS_API_KEY` / `MEMBER_TTS_MODEL` / `MEMBER_TTS_VOICE`（及可选 `MEMBER_TTS_PROTOCOL`） | 既有配音配置，不动 |
| 计价类 `MEMBER_PRICE_*`、`MEMBER_RELAY_RATE`、`MEMBER_USD_CNY`、`MEMBER_WEEKLY_PRICE_CENTS`、`MEMBER_CIRCUIT_RATIO` 等 | 既有值，不动 |

`ALIPAY_NOTIFY_URL`/`ALIPAY_RETURN_URL` **无需设置**：代码按 `BETTER_AUTH_URL` + 前缀默认推导为

- notify：`https://jiangjie.gingers.cloud/desktop-membership/api/payments/alipay/notify`
- return：`https://jiangjie.gingers.cloud/desktop-membership/payment/return`

### 3.3 删除（EPay 遗留）

`EPAY_API_URL`、`EPAY_PID`、`EPAY_KEY`、`EPAY_MODE`、`EPAY_PAY_TYPE`、`EPAY_NOTIFY_URL`、`EPAY_RETURN_URL`（以备份文件里实际出现的为准）。旧值保留在 `service.env.epay-backup`（0600）供回滚。

保存后确认权限仍为 0600：`sudo stat -c '%a %U' /etc/jiangjie-membership-beta/service.env`。env 由 systemd 在重启时读入，第 4 节 CI 部署会重启服务。

## 4. 合入 PR → CI 自动部署

1. 确认第 1–3 节全部完成。
2. 合入支付宝切换 PR 到 `main`（PR 含集成代码、流水线适配、本 runbook）。
3. Actions 页观察 `Deploy Membership Backend`：test 作业（`npm ci` + `npm test` + 部署程序单测）→ deploy 作业（打包 8 文件 → SSH 投递 → 服务器校验、备份、替换、重启 `jiangjie-membership-beta`、公网冒烟）。
4. 失败处理：
   - `package.json differs from installed dependencies` → 第 1 节未做或清单被改过，重做第 1 节后在 Actions 页手动重跑（`workflow_dispatch`）。
   - `ZIP must contain exactly the eight expected flat files` → 第 2 节未做，服务器仍是旧部署程序。
   - 冒烟失败 → 部署程序已自动恢复旧代码；查 `journalctl -u jiangjie-membership-beta -n 100` 定位后重跑。

## 5. 反代放行检查 + 部署后验证（队友）

### 5.1 异步通知 POST 路径放行

Nginx 参考配置 [`scripts/jiangjie-preview.nginx.conf`](../scripts/jiangjie-preview.nginx.conf) 已把嵌套 location 更新为 alipay 路径。外层 `location ^~ /desktop-membership/` 本就代理所有方法，嵌套块仅关闭 access_log；**核对服务器实际 Nginx 配置**没有对 `/desktop-membership/api/payments/alipay/notify` 的方法限制、鉴权或重定向，然后 `sudo nginx -t && sudo systemctl reload nginx`（如有改动）。

公网探测（部署完成后执行）：

```sh
# POST 通知路径：期望 400（应用拒收无效签名，body 为 fail），证明 POST 已到达应用
curl -s -o /dev/null -w 'status=%{http_code} redirect=%{redirect_url}\n' \
  -X POST https://jiangjie.gingers.cloud/desktop-membership/api/payments/alipay/notify --data 'probe=1'
# 回跳页：期望 200 且渲染「支付结果处理中」
curl -s https://jiangjie.gingers.cloud/desktop-membership/payment/return
```

判定：`status=400` 且 `redirect=` 为空 → 放行正常。出现 404/403/405（Nginx 拦截）或 301/302（重定向，支付宝要求 notify_url 无重定向）→ 修 Nginx 后重测。验收期间可临时注释嵌套块里的 `access_log off;` 以便在 access log 留下通知 POST 记录，验收后恢复。

### 5.2 服务健康

```sh
systemctl is-active jiangjie-membership-beta        # 期望 active
journalctl -u jiangjie-membership-beta -n 50 --no-pager
curl -s https://jiangjie.gingers.cloud/desktop-membership/api/member   # 期望 401 {"error":"unauthorized"}
```

## 6. 真实收款验收清单（Terry 付款，队友取证）

逐项执行并记录证据；未执行的项标「待验证」，不得宣称通过。运营 inspect 命令（服务器本机）：

```sh
/opt/jiangjie-preview/node /opt/jiangjie-membership-beta/grant.mjs \
  /var/lib/jiangjie-membership-beta/membership.sqlite inspect <邮箱>
```

（`grant.mjs`/`invite.mjs` 属运营工具，不在 CI 发布包内；若服务器缺失或过旧，从仓库检出目录拷贝。）

| # | 验收项 | 操作/命令 | 通过判据 | 结果 |
|---|---|---|---|---|
| A | 服务健康 | 第 5.2 节三条命令 | active；无启动报错；401 JSON | 待验证 |
| B | 收款可用 | 桌面端登录生产服务（`https://jiangjie.gingers.cloud/desktop-membership`），`GET /api/member`（带 Bearer） | `purchaseAvailable:true`；下单不再返回 `503 payment_unconfigured` | 待验证 |
| C | 下单返回真实支付页 | 桌面端发起购买周卡 → `POST /api/orders`（plan=weekly_6）返回 `payUrl` → 浏览器打开 `payUrl`（`/payment/checkout/:id`） | 自动提交签名表单跳转**生产**收银台 `excashier.alipay.com`（绝非 `*.alipaydev.com` 沙箱域）；商品「讲界 6 元周卡（7 天）」、金额 6.00 元、收款方为本商户 | 待验证 |
| D | 真实支付 → 履约 → 周卡 active | **Terry 本人**完成一笔真实 6 元支付；桌面端轮询订单 | `GET /api/orders/:id` 状态 `fulfilled`；`GET /api/member` 周卡 `active`、到期时间为付款后 7 天；客户端界面可见周卡生效 | 待验证 |
| E | 通知验签或查单兜底证据 | 见下方取证流程 | 至少一条链路被真实证据证实 | 待验证 |
| F | 回跳页渲染 | 支付完成后浏览器回跳 `/payment/return?...` | 200；验签通过显示「支付结果确认中」，否则中性页「支付结果处理中」；无报错 | 待验证 |

### E 项取证流程（区分通知与查单兜底）

成功通知与成功查单在代码里都不打日志（仅拒收/失败写 `[membership:alipay]` 审计行），用「关闭轮询」隔离两条链路：

1. 桌面端下单拿到 `payUrl` 后**完全退出桌面端**（停止每 2.5 秒的订单轮询）。
2. 浏览器打开 `payUrl` 完成真实支付，等待 60 秒，期间不访问任何订单接口。
3. 服务器执行 inspect：订单已 `fulfilled` 且带支付宝交易号 ⇒ **异步通知验签履约生效**（期间没有任何查单请求）。
4. 若仍 `pending`：打开桌面端触发轮询查单，订单随后 `fulfilled` ⇒ **主动查单兜底生效**；同时说明通知链路可能受阻，检查第 5.1 节与 `journalctl -u jiangjie-membership-beta | grep membership:alipay` 的拒收原因（如 `invalid_signature` → 核对支付宝公钥；`merchant_mismatch` → 核对 APPID）。
5. 重新打开桌面端确认周卡 active（D 项客户端可见部分）。

把实际走通的链路、订单号、交易号、时间戳记入交接文件。两条链路都失败 ⇒ 触发第 7 节回滚评估。

## 7. 回滚预案（git revert 到 EPay 版本）

### 触发条件（任一）

1. 部署后 `purchaseAvailable:false` / 下单持续 `503 payment_unconfigured`，且 env 排查短时间无法修复。
2. 收银台报商户/APPID/签名类错误，无法完成真实下单。
3. 真实付款成功但通知与查单**两条链路都无法履约**（资金已扣、权益不发，最高优先级）。
4. 服务崩溃循环，或 CI 冒烟失败且自动恢复也失败。
5. 黑客松截止前出现其他支付相关 P0，修复时间不够。

### 回滚顺序（服务器准备必须先于 revert 合入，否则 CI 校验失败）

1. **留证**：`journalctl -u jiangjie-membership-beta -n 200`；inspect 受影响账号，记录所有 `pending` 的支付宝订单号（回滚后 EPay 代码不会履约这些订单：已扣款的通过支付宝商家后台退款，或人工登记补发，逐单闭环）。
2. **管理员**恢复旧部署程序：
   ```sh
   sudo install -o root -g root -m 0755 /usr/local/sbin/jiangjie-deploy-membership.epay-backup /usr/local/sbin/jiangjie-deploy-membership
   ```
3. **队友**恢复旧依赖清单并重装：
   ```sh
   cd /opt/jiangjie-membership-beta
   sudo cp -a package.json.epay-backup package.json
   sudo cp -a package-lock.json.epay-backup package-lock.json
   sudo chown jiangjie-membership-beta:jiangjie-membership-beta package.json package-lock.json
   sudo -u jiangjie-membership-beta npm ci
   ```
4. **队友**恢复旧 env（EPAY_* 回来；ALIPAY_* 随备份移除）：
   ```sh
   sudo cp -a /etc/jiangjie-membership-beta/service.env.epay-backup /etc/jiangjie-membership-beta/service.env
   ```
5. **revert 整个合入提交**（必须连同流水线适配一起回退）：
   ```sh
   git revert -m 1 <合并提交SHA>
   ```
   走 PR 合入 `main` → CI 自动部署 EPay 代码并重启。
6. **验证**：CI 冒烟通过；`/api/member` 401；EPay 下单链路恢复（可用测试账号下一单验证 `payUrl` 指向 EPay 收银台）。

数据说明：回滚只换代码与配置，**不动数据库**；已履约的支付宝订单与已签发周卡继续有效。紧急情况下（CI 不可用）可由队友从合并前提交手工恢复 6 个运行时源文件并 `sudo systemctl restart jiangjie-membership-beta`，事后仍须补 revert 使仓库与生产一致。

## 8. 黑客松提交检查单（截止 12.09 23:59）

| 项 | 内容 | 状态 |
|---|---|---|
| 真实支付路径 | 第 6 节 A–F 全部通过并留证 | 待验证 |
| 评委访问 | 方案已确认（2026-12-01）：**一次性邀请码**。队友在服务器生成 N 枚（数量由 Terry 定），私有保存、授权渠道发放；评委注册填码得 3 次体验额度，可完整体验制作，也可自购周卡。不改注册配置（邀请码保持选填，无码注册 0 赠片） | 待生成 |
| 评委邀请码生成 | `umask 077; /opt/jiangjie-preview/node /opt/jiangjie-membership-beta/invite.mjs /var/lib/jiangjie-membership-beta/membership.sqlite <N> > 评委邀请码.txt`，输出只出现一次，文件权限 0600，不入库不外传 | 待执行 |
| 公网入口 | 官网与 Windows 客户端下载可用（官网当前指向已验收的 .14 离线包）；评委按官网指引安装 | 待复核 |
| 演示材料 | 真实支付录屏/截图、周卡生效界面、评委体验指引（注册→填邀请码→制作→购买周卡） | 待准备 |
| 时间缓冲 | 建议 12.07 前完成全部验收，留 2 天修复缓冲；12.09 23:59 前提交 | 计划 |