# 讲界会员服务 · 支付宝生产部署一次性执行单（队友 Agent 直接照跑）

> 本文档自包含：按顺序执行 §1→§8，每步都有验证判据，验证不通过就停在本步排障，不得跳到下一步。
> 背景：生产支付渠道从 EPay 切换为支付宝官方「AI 网页应用收款」（alipay.trade.page.pay）。代码已在 PR #27（分支 `ops/alipay-production-cutover`），支付宝侧签约已生效、应用已上线。
> 详细版参考仓库内 `membership/PAYMENT-ALIPAY-PRODUCTION-RUNBOOK.md`，两者冲突时以本文档为准。

## 红线（违反即停）

1. **应用私钥**（`ALIPAY_PRIVATE_KEY`）绝不出现在聊天记录、仓库、日志、shell 历史里；只能由队友本人在服务器上用编辑器直写 env 文件。
2. 所有备份文件权限 0600，私钥与 env 文件不外传、不截图。
3. 每步验证结果如实记录（通过/失败/待验证），未验证不得宣称完成。
4. 服务器现状不动的部分（数据库、既有业务 env 值）严禁顺手"优化"。

## 0. 前置输入（Terry 在发起部署前直接给到队友本人，不经群聊）

| 项 | 值 |
|---|---|
| 生产 APPID | `2021007129614164`（已上线，无需再确认） |
| 支付宝公钥 | Terry 提供 `2021007129614164-alipayPublicKey.keytext` 文件内容（单行 base64） |
| 应用私钥 | Terry 线下安全渠道提供（PKCS#1 单行 base64，无 PEM 头尾） |
| 部署代码版本 | 仓库 `akechi0819-lgtm/knowledge-video-requirements` 分支 `ops/alipay-production-cutover`（≥ 提交 `b115d59`） |
| 邀请码数量 N | 待 Terry 确认（§8 才需要） |

生产布局（既有约定，全部已存在）：运行时目录 `/opt/jiangjie-membership-beta`，systemd 服务 `jiangjie-membership-beta`（同名专用用户，监听 `127.0.0.1:18787`），SQLite `/var/lib/jiangjie-membership-beta/membership.sqlite`，env 文件 `/etc/jiangjie-membership-beta/service.env`（0600），Node `/opt/jiangjie-preview/node`（≥24.15），Nginx 将 `/desktop-membership/` 反代到本服务。

开始前提取仓库（记检出目录为 `$REPO`）：

```sh
git clone https://github.com/akechi0819-lgtm/knowledge-video-requirements.git /tmp/jiangjie-deploy-repo
cd /tmp/jiangjie-deploy-repo && git fetch origin ops/alipay-production-cutover && git checkout ops/alipay-production-cutover
export REPO=/tmp/jiangjie-deploy-repo
git log --oneline -1   # 必须 ≥ b115d59
```

执行顺序不可颠倒：**§1 → §2 → §3 全部完成并验证后，才能做 §4 合入**。

## 1. 服务器依赖更新

CI 部署程序要求发布包里的 `package.json`/`package-lock.json` 与服务器已安装的**逐字节一致**（本次新增 `alipay-sdk@4.14.0`）。

```sh
cd /opt/jiangjie-membership-beta
sudo cp -a package.json package.json.epay-backup
sudo cp -a package-lock.json package-lock.json.epay-backup
sudo cp "$REPO/membership/package.json" "$REPO/membership/package-lock.json" .
sudo chown jiangjie-membership-beta:jiangjie-membership-beta package.json package-lock.json
sudo -u jiangjie-membership-beta npm ci
```

验证（期望输出 `alipay-sdk ok`）：

```sh
cd /opt/jiangjie-membership-beta
/opt/jiangjie-preview/node --input-type=module -e "import('alipay-sdk').then(()=>console.log('alipay-sdk ok'))"
```

**不重启服务**——旧代码仍在运行，新增依赖无影响。§1 做完尽量紧接 §4，缩短新旧清单不一致窗口。

## 2. 更新服务器固定部署程序（需 root）

部署程序的文件清单必须与 CI 打包清单一致（本次 `epay.mjs`→`alipay.mjs`）。

```sh
python3 -m unittest discover -s "$REPO/scripts/membership"   # 期望 OK（3 项），失败即停
sudo cp -a /usr/local/sbin/jiangjie-deploy-membership /usr/local/sbin/jiangjie-deploy-membership.epay-backup
sudo install -o root -g root -m 0755 "$REPO/scripts/membership/jiangjie-deploy-membership.py" /usr/local/sbin/jiangjie-deploy-membership
```

验证：`grep -c "alipay.mjs" /usr/local/sbin/jiangjie-deploy-membership` ≥ 1 且 `grep -c "epay.mjs" ...` = 0。

## 3. 配置生产环境变量

**只用编辑器写入**（`sudoedit` 或 `sudo vim`），严禁 `export`/`echo >>`（会进 shell 历史）：

```sh
sudo cp -a /etc/jiangjie-membership-beta/service.env /etc/jiangjie-membership-beta/service.env.epay-backup
sudoedit /etc/jiangjie-membership-beta/service.env
```

### 3.1 新增（值来自 §0 前置输入）

```
ALIPAY_APP_ID=2021007129614164
ALIPAY_PRIVATE_KEY=<Terry 线下给的 PKCS#1 单行>
ALIPAY_PUBLIC_KEY=<Terry 给的 keytext 单行内容（支付宝公钥，不是应用公钥）>
ALIPAY_GATEWAY=https://openapi.alipay.com/gateway.do
```

`ALIPAY_NOTIFY_URL` / `ALIPAY_RETURN_URL` **不要设置**（代码自动推导为 `https://jiangjie.gingers.cloud/desktop-membership/api/payments/alipay/notify` 和 `.../payment/return`）。

### 3.2 保留（一个都不动）

`BETTER_AUTH_URL=https://jiangjie.gingers.cloud/desktop-membership`、`MEMBER_PATH_PREFIX=/desktop-membership`、`BETTER_AUTH_SECRET`、`MEMBER_DATABASE`、`MEMBER_CHAT_*`、`MEMBER_TTS_*`、全部计价类 `MEMBER_*`。

### 3.3 删除（EPay 遗留，按备份里实际出现的为准）

`EPAY_API_URL`、`EPAY_PID`、`EPAY_KEY`、`EPAY_MODE`、`EPAY_PAY_TYPE`、`EPAY_NOTIFY_URL`、`EPAY_RETURN_URL`。

### 3.4 验证

```sh
sudo stat -c '%a %U' /etc/jiangjie-membership-beta/service.env    # 期望 600 root
grep -c '^EPAY_' /etc/jiangjie-membership-beta/service.env        # 期望 0
grep -o '^ALIPAY_[A-Z_]*' /etc/jiangjie-membership-beta/service.env  # 期望恰好 APP_ID/PRIVATE_KEY/PUBLIC_KEY/GATEWAY 四行
grep -c 'ALIPAY_SANDBOX' /etc/jiangjie-membership-beta/service.env   # 期望 0（或值不为 true）
ls /opt/jiangjie-membership-beta/.alipay-sandbox.json 2>/dev/null    # 期望不存在
```

三项必填（APP_ID/PRIVATE_KEY/PUBLIC_KEY）缺任一 → 服务会 `purchaseAvailable:false`、下单 503，属预期保护，回去补配置。

## 4. 合入 PR → CI 自动部署

1. 确认 §1–§3 全部验证通过，回报 Terry，**由 Terry 合入 PR #27**（merge 到 `main`）。
2. 在 Actions 页观察 `Deploy Membership Backend`：test 作业（npm ci + npm test + 部署程序单测）→ deploy 作业（打包 8 文件 → SSH 投递 → 服务器校验/备份/替换/重启 → 公网冒烟）。
3. 常见失败与处理：
   - `package.json differs from installed dependencies` → §1 未做或清单被改，重做 §1 后在 Actions 手动重跑（workflow_dispatch）。
   - `ZIP must contain exactly the eight expected flat files` → §2 未做，服务器还是旧部署程序。
   - 冒烟失败 → 部署程序已自动回滚旧代码；`journalctl -u jiangjie-membership-beta -n 100` 定位后重跑。

## 5. 反代放行检查 + 部署后验证

### 5.1 Nginx 通知路径

核对服务器实际配置：`/desktop-membership/api/payments/alipay/notify` 无方法限制、无鉴权、无重定向（参考仓库 `scripts/jiangjie-preview.nginx.conf`，外层 `location ^~ /desktop-membership/` 本就代理所有方法）。有改动则：

```sh
sudo nginx -t && sudo systemctl reload nginx
```

公网探测（部署完成后执行）：

```sh
curl -s -o /dev/null -w 'status=%{http_code} redirect=%{redirect_url}\n' \
  -X POST https://jiangjie.gingers.cloud/desktop-membership/api/payments/alipay/notify --data 'probe=1'
curl -s https://jiangjie.gingers.cloud/desktop-membership/payment/return
```

判定：第一条 `status=400` 且 `redirect=` 为空 → 放行正常。出现 404/403/405 或 301/302 → 修 Nginx 重测（支付宝要求 notify_url 不能重定向）。

### 5.2 服务健康

```sh
systemctl is-active jiangjie-membership-beta                      # 期望 active
journalctl -u jiangjie-membership-beta -n 50 --no-pager           # 无启动报错
curl -s https://jiangjie.gingers.cloud/desktop-membership/api/member  # 期望 401 {"error":"unauthorized"}
```

## 6. 真实收款验收（Terry 付款，队友取证）

服务器运营 inspect 命令：

```sh
/opt/jiangjie-preview/node /opt/jiangjie-membership-beta/grant.mjs \
  /var/lib/jiangjie-membership-beta/membership.sqlite inspect <邮箱>
```

（`grant.mjs`/`invite.mjs` 不在 CI 发布包内，服务器缺失时从 `$REPO` 拷贝。）

| # | 验收项 | 通过判据 |
|---|---|---|
| A | 服务健康 | §5.2 三条命令全部符合期望 |
| B | 收款可用 | 桌面端登录后 `GET /api/member`（Bearer）返回 `purchaseAvailable:true`；下单不再 503 |
| C | 真实收银台 | `POST /api/orders`（plan=weekly_6）→ 打开 `payUrl` → 跳**生产**收银台 `excashier.alipay.com`（绝非 `*.alipaydev.com`）；商品「讲界 6 元周卡（7 天）」6.00 元、收款方为本商户 |
| D | 支付→履约 | Terry 本人真实付 6 元；`GET /api/orders/:id` = `fulfilled`；`GET /api/member` 周卡 `active`、到期=付款后 7 天；客户端可见生效 |
| E | 通知/查单证据 | 见下方隔离流程，至少一条链路有真实证据 |
| F | 回跳页 | 支付后回跳 `/payment/return` 返回 200，渲染确认中/处理中页面，无报错 |

**E 项隔离取证流程**：

1. 拿到 `payUrl` 后**完全退出桌面端**（停掉 2.5s 轮询）。
2. 浏览器打开 `payUrl` 完成真实支付，等 60 秒，期间不访问任何订单接口。
3. 服务器 inspect：订单已 `fulfilled` 且带交易号 ⇒ 异步通知链路生效。
4. 若仍 `pending`：重开桌面端触发轮询，订单随后 `fulfilled` ⇒ 查单兜底生效，但通知链路可能受阻——查 §5.1 和 `journalctl -u jiangjie-membership-beta | grep membership:alipay`（`invalid_signature`→核对支付宝公钥；`merchant_mismatch`→核对 APPID）。
5. 记录订单号、交易号、时间戳，回传给 Terry 写入交接文档。两条链路都失败 ⇒ 触发 §7 回滚评估。

## 7. 回滚（仅在触发条件出现时执行）

触发条件（任一）：下单持续 503 且 env 短期修不好；收银台报商户/APPID/签名错误；真实付款成功但通知+查单双链路都无法履约（最高优先级）；服务崩溃循环；截止前出现修不完的 P0。

顺序（服务器准备**必须先于** revert 合入）：

1. 留证：`journalctl -u jiangjie-membership-beta -n 200`；inspect 受影响账号，记录所有 `pending` 支付宝订单号（已扣款的走支付宝商家后台退款或人工补发，逐单闭环）。
2. 恢复旧部署程序：`sudo install -o root -g root -m 0755 /usr/local/sbin/jiangjie-deploy-membership.epay-backup /usr/local/sbin/jiangjie-deploy-membership`
3. 恢复旧依赖清单并重装：
   ```sh
   cd /opt/jiangjie-membership-beta
   sudo cp -a package.json.epay-backup package.json
   sudo cp -a package-lock.json.epay-backup package-lock.json
   sudo chown jiangjie-membership-beta:jiangjie-membership-beta package.json package-lock.json
   sudo -u jiangjie-membership-beta npm ci
   ```
4. 恢复旧 env：`sudo cp -a /etc/jiangjie-membership-beta/service.env.epay-backup /etc/jiangjie-membership-beta/service.env`
5. Terry 执行 `git revert -m 1 <合并提交SHA>` 走 PR 合入 → CI 自动回退部署。
6. 验证：冒烟通过、`/api/member` 401、EPay 下单链路恢复。

回滚不动数据库；已履约订单和已签发周卡继续有效。

## 8. 评委邀请码（验收通过后，数量 N 由 Terry 给定）

```sh
umask 077
/opt/jiangjie-preview/node /opt/jiangjie-membership-beta/invite.mjs \
  /var/lib/jiangjie-membership-beta/membership.sqlite <N> > 评委邀请码.txt
chmod 600 评委邀请码.txt
```

输出只显示一次、只落盘一次；文件权限 0600，不入库、不发群。评委注册时填码得 3 次体验额度，可自购周卡；注册配置不动（邀请码保持选填）。

## 回报格式（每完成一步在本执行单对应节下记录）

```
§1 依赖更新：通过/失败（alipay-sdk ok 输出）
§2 部署程序：通过/失败（单测 OK + grep 结果）
§3 env：通过/失败（4 项验证命令输出）
§4 CI：run 链接 + 结论
§5 探测：status/redirect 实际值 + 健康检查输出
§6 A–F：逐项 通过/待验证 + 订单号/交易号/时间戳
```

全部完成后把回报结果 + §6 证据发回给 Terry，由其回填 `membership/PAYMENT-ALIPAY-HANDOFF.md` 并提交。
