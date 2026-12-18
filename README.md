# magpie-maas

蚂蚁数科 **DTMaaS**（[maas.antdigital.com](https://maas.antdigital.com)）的 Magpie 供应商插件。

- 供应商 id：`dtmaas` → 模型 id 形如 `dtmaas/qwen3.8-max`
- 统一接入端点：`https://maas-api.antdigital.com/v1`（OpenAI 兼容 Chat Completions）
- 鉴权：DTMaaS API Key（`Authorization: Bearer <key>`）

## 功能

| 功能 | 说明 |
|---|---|
| API Key 登录 | 在 maas.antdigital.com 控制台「API Key」页面创建的 MaaS API Key |
| **模型列表自动获取** | `provider.models` 实时调用 `GET https://maas-api.antdigital.com/v1/models`（Anthropic 兼容，支持游标分页 `after_id`）→ 自动映射 `display_name`、`max_input_tokens`、`max_tokens`、`created_at`；该接口不可用时回退 `GET https://maas-api.antdigital.com/compatible-mode/v1/models`（OpenAI 兼容，一次返回全量） |
| **剩余积分（Credits）** | `auth.usage` 调用 DTMaaS 控制台 `GET /api/v1/tenants/{tenantId}/credit/plan/overview`，返回总 Credits、剩余 Credits（`balance` 窗口，路由按它走）、本月已消费，以及每个生效套餐的已用/剩余 |
| 失败保护 | 模型列表全部失败时 `magpie.fellBack`，保留上一次的列表并注明原因；控制台 Cookie 失效（403）时给出提示，不把账号标记为失效 |

## 安装

```powershell
# 在插件目录（本目录）执行：目录就地加载
& "C:\Users\zaocan\Desktop\magpie-windows-amd64.exe" plugin add .
```

或把本目录路径给 `plugin add`。装好后到 Magpie「模型 → 供应商」能看到「蚂蚁数科 DTMaaS」，点登录。

## 登录（两种方式）

### 1. DTMaaS API Key

在 [maas.antdigital.com](https://maas.antdigital.com) 控制台 → API Key 页面创建，形如 `sk-...`。
保存后即可使用：`provider.models` 会自动拉取这个 Key 可访问的模型并刷新目录。

### 2. 浏览器登录（用当前电脑的浏览器）— 用于「剩余积分」

`auth.usage` 的控制台接口是 Cookie 登录态（AntCloud IAM）。选「**浏览器登录（在当前电脑的浏览器打开）**」这个登录方式。
在云端 Magpie 上也可用：**不会在服务器上找 Chrome**，而是由 Magpie 把 DTMaaS 控制台在**你当前电脑的浏览器**里打开。

1. 按提示填一次 DTMaaS API Key（和 API Key 登录用同一个 Key，成功后合并到同一个账号）。
2. Magpie 在你当前电脑的浏览器打开 `https://maas.antdigital.com/console/token-plan`，在里面正常登录。
3. 按 F12 打开开发者工具 → Console（控制台），粘贴下面这行并回车（它会把结果复制到剪贴板）：

   ```js
   const i=JSON.parse(localStorage.getItem('dtmaas_user_info')||'{}');copy(JSON.stringify({tenantId:i.tenantId||i.userId||'',email:i.email||'',cookie:document.cookie}))
   ```

4. 回到 Magpie 的登录框，把整段 JSON 粘进去提交。
5. 插件会用 `tenantId` + Cookie 调一次 `credit/plan/overview` 验证，成功后写入账号 metadata（`consoleCookie` / `tenantId`），`auth.usage` 马上显示 **Credits 剩余**。

> 若提示 HTTP 403（部分 HttpOnly Cookie 不在 `document.cookie` 里）：F12 → Network → 刷新页面 → 点任一
> `maas.antdigital.com` 的请求 → Headers → Request Headers → 复制 `Cookie:` 的整行值，把它替换 JSON 的 `cookie` 字段后再提交。

登录后账号卡片会显示 **Credits 剩余**（`balance` 窗口，magpie 显示“剩余 N 积分”，路由按剩余数决定先后），
下面还带「本月已消费 Credits」和每个生效套餐的明细（套餐名 / 已用 / 总量 / 到期日）。

不登录浏览器也能正常用模型（API Key 方式），只是看不到积分。

> 本机 Magpie（和用户同一台电脑）仍保留了旧的 Chrome CDP 自动读取函数（`browserLoginAuthorize`），
> 但页面上的登录按钮现在走的是上面这条「当前电脑浏览器」的流程，云服务器上没有 Chrome 也能用。

## 数据口径

- `credit/plan/overview` 返回的 `totalRemainingCredit` → 窗口 `Credits.balance`（同时给 `balanceText` 如 `72,000`）。
- `totalCredit` → `Credits.limit`；`monthlyConsumedCredit` → 「本月已消费 Credits」。
- `activePackages[]` → 每条一个 `aside` 窗口，用 `usedCredit/totalCredit` 算百分比。
- 其它：`totalConsumedCredit`、每包的 `expireTime`（作为 `resetsAt`）。

## 开发 / 测试

```powershell
node --test test.mjs
```

测试用 mock fetch 覆盖：Anthropic 分页模型列表、OpenAI 回退、两者全失败时的 `magpie.fellBack`、
credit overview → usage 映射、无 Cookie 提示、403 提示。

可选冒烟（需要本机 Chrome / Edge，会弹专用浏览器窗口，跑完自动关）：

```powershell
node smoke-browser-login.mjs   # 用 CDP 模拟登录态，验证能自动读到 tenantId + Cookie
```
