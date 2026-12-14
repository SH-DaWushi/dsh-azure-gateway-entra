# 中文快速开始

面向 DeepSeek Harness（DSH）的 Azure AI Gateway · Entra SSO 适配插件。

> **状态：预览版，未做云端验收。** 本仓库只有离线测试（合成请求 + 模拟响应）。**没有**在真实 Azure 部署上验证，制作过程中也没有发起任何真实模型调用。请在你自己的环境中自行验证。
>
> 本项目为独立、非官方项目，与 Microsoft、Azure、OpenAI、DeepSeek 均无隶属、背书或支持关系。

英文主文档见 [README.md](../README.md)。

## 它做什么

- 注册模型提供方 `azure-gateway-entra`，以及你在 `models` 中声明的模型别名。
- 使用 OAuth 2.0 授权码 + PKCE（S256）登录 Microsoft Entra ID，走 **公共客户端** 应用注册，回调到 `http://localhost` 或 `http://127.0.0.1` 的临时端口。不需要客户端密钥，不用设备码，不依赖 Azure CLI。
- 申请的委托作用域为 `https://ai.gateway.azure.com/Data.All`，附带 `openid`、`profile`、`offline_access`。
- 访问令牌和刷新令牌**仅保存在 DSH 宿主内存**中，不写入配置、设置或日志，退出登录或关闭 DSH 即消失。
- 请求以 `Authorization: Bearer <Entra 令牌>` 发往你配置的网关地址。网关再以它自己的配置访问模型部署，这部分不在本插件范围内。
- 拒绝与 `tenantId` 不一致的租户登录；配置 `expectedUsername` 时还会拒绝其他账号。
- 只接受干净的 HTTPS 地址：主机必须是 `*.ai.gateway.azure.com`，路径必须是 `/<路由>/models/openai/v1/chat/completions`，且不带端口、用户信息、查询串或片段。

## 前置条件

- DSH `0.3.0-rc.1`（`engines.dsh` 声明的版本）。
- 一个 **公共客户端**（本机/桌面类型）的 Microsoft Entra 应用注册：重定向 URI 为 `http://localhost`（或 `http://127.0.0.1`），对 Azure AI Gateway 作用域有委托权限，并已在租户内获得管理员同意。
- 一个可用的网关运行时地址，以及至少一个你有权使用的模型路由别名。这些都不由本插件创建或授权。

## 安装与配置

仓库内的 `cordis.patch.yml` **默认 `disabled: true`，且只有占位值**，因此安装本身不会激活任何指向假标识的提供方。安装后仍是未启用状态，直到你填入自己的配置。

1. **取得目录**：克隆或复制本仓库到本地路径。
2. **作为本地插件安装**：在 DSH 中打开 **插件（Plugins）→ 添加插件（Add plugin）**，选择本目录的绝对路径。本地目录安装是链接方式，之后对目录的修改会在下次配置重组时生效。
3. **在你自己的补丁层中启用并填写真实值**，不要把真实标识写进本仓库。在配置文件 `<profile 目录>/cordis.patch.yml`（用户补丁层，在所有 bundle 层之后应用）里按 id 覆盖：

   ```yaml
   - id: azure-gateway-entra
     name: '@local/dsh-azure-gateway-entra'
     disabled: false
     config:
       tenantId: '<你的目录（租户）ID>'
       clientId: '<你的应用（客户端）ID>'
       endpoint: 'https://<你的网关主机>.ai.gateway.azure.com/<路由>/models/openai/v1/chat/completions'
       models:
         - id: '<你的模型别名>'
           name: '<显示名称>'
   ```

    覆盖会**整体替换** `config`，所以要把需要的字段全部写全。先备份个人配置，在其中合并覆盖条目，不要替换整个文件；配置必须留在仓库之外，不要把真实值填入 Git 已跟踪的占位配置。更新个人配置后重启 DSH Desktop。

4. **登录**：打开 **插件 → 已安装 → Azure AI 网关（Entra SSO）**，点击 **登录（Sign in）**，在浏览器中用 Microsoft Entra 账号完成登录。该账号还需要网关运行时权限（例如 AI Gateway 的模型用户角色）。
5. **使用模型**：新建 DSH 会话，选择你配置的别名。真实调用可能在你自己的订阅上产生 Azure 费用。

如果登录不可用，请检查插件是否已启用、`clientId` 是否已配置、DSH 是否监听环回地址。环回绑定本身不提供用户隔离。

如果已安装同名插件，请先备份私有配置，在覆盖条目中保留原提供方和模型 ID，重启后先检查目录再发送请求。不要同时启用两个同名安装。

## 配置字段

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `tenantId` | UUID 字符串 | 必填 | 目录（租户）ID，必须是 GUID。 |
| `clientId` | UUID 字符串 | `""` | 应用（客户端）ID，必须是 GUID。为空表示尚未配置登录，**绝不是**客户端密钥。 |
| `expectedUsername` | 字符串 | `""` | 可选账号白名单，如 `name@example.com`。不匹配则拒签。 |
| `endpoint` | URL 字符串 | 必填 | 网关 Chat Completions 完整地址，按上文规则校验。 |
| `redirectHost` | `localhost` \| `127.0.0.1` | `localhost` | 回调监听使用的环回主机。 |
| `redirectPort` | 0–65535 整数 | `0` | `0` 表示自动选空闲端口；须与应用注册允许的重定向一致。 |
| `redirectPath` | 字符串 | `/` | 回调监听路径，须与注册的重定向 URI 一致。 |
| `models` | 数组 | 必填 | 至少一项；`id` 必须唯一且非空白。 |

`models[]` 每一项：

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `id` | 字符串 | 必填 | 发往网关的模型路由/别名选择器。 |
| `name` | 字符串 | 必填 | DSH 中显示的名称。 |
| `contextWindow` | 整数 | `0` | `0` 表示沿用 DSH 默认。 |
| `maxOutputTokens` | 整数 | `0` | `0` 表示沿用 DSH 默认。 |
| `apiStyle` | `chat-completions` | `chat-completions` | 唯一允许值。本插件不实现 Responses API。 |
| `toolSupport` | `supported` \| `unsupported` | 未设置 | 只在**已验证**函数工具支持时声明。未验证就留空。 |
| `reasoningEffort` | `none` \| `low` \| `medium` \| `high` \| `xhigh` | 未设置 | 设置后会作为 `reasoning_effort` 发送；调用方请求不同档位会被本地拒绝。 |
| `temperatureSupport` | 布尔 | `false` | 仅在你验证过该路由接受 `temperature` 时开启。 |
| `stopSupport` | 布尔 | `false` | 仅在你验证过该路由接受 `stop` 时开启。 |

## 能力必须声明，不能靠猜

本插件**不会**从型号或别名推断能力，必须由你声明已验证的结果——靠猜正是本插件要防的那类故障的来源。

当某路由声明为 `toolSupport: unsupported` 时，带工具的请求会在**取令牌和发请求之前**就地失败，并明确提示这是模型能力限制。插件不会悄悄删掉你的工具，也不会自行切换 API 形态。

微软文档指出 GPT-6 系列在 Chat Completions 上限制函数工具；对 `gpt-6.2-sol` 的说明是函数工具需改用 Responses API（见 [Tool calling with reasoning models](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/reasoning#tool-calling-with-reasoning-models)）。这是**型号族**的文档属性，它本身**不能**说明你的网关别名实际解析到哪个模型，也**不能**解释某次历史请求被拒的具体原因。请先确认别名背后的部署，再下结论。

若需要工具调用，请使用经验证在 Chat Completions 上支持函数工具的别名，并声明 `toolSupport: supported`。如果网关上没有这样的别名，本插件就无法提供工具调用；新增 Responses API 通道不在本次发布范围内。

## 限制

- **仅 Chat Completions**：支持文本与工具调用块；图片、文件等内容块会被本地拒绝，而不是静默丢弃。
- **单机、单用户可信**：登录需要环回监听。不要通过反向代理、隧道、端口转发或共享访问把该 DSH 暴露出去——登录后该宿主上的所有会话共用一个 Entra 身份。
- **一个插件实例只对应一个网关地址。**
- **采样参数按模型选开**：`temperature`、`stop` 默认拒绝，验证后为该模型单独开启。
- **输出上限映射**：DSH 的 `maxTokens` 会作为 `max_completion_tokens` 发送，因为当前推理模型拒绝已弃用的 `max_tokens`。
- **不管理配额、费用和内容过滤**，这些属于你的网关与部署配置。
- **不构成对本机的安全边界**：令牌存在宿主内存中，能在该宿主执行代码的一方即可读取。

## 排查

见 [troubleshooting.md](troubleshooting.md)：标题请求成功但主对话失败、本地失败类别如何解读、以及在下结论前应当核实什么。

## 验收状态

- 离线单元测试覆盖配置校验、PKCE 与环回处理、令牌刷新规则、请求序列化、能力声明拒绝、流式错误映射，全部基于合成输入与模拟响应：`node --test test/*.test.mjs`。
- 使用实际安装的 DSH 运行时在隔离进程中挂载适配器，以合成配置验证模型注册和发送前拒绝，未发起网络请求。
- **未验证**：真实 Azure 登录、真实网关请求、真实模型输出、任一部署的别名映射、配额行为，以及在 DSH 插件页面中的渲染效果。
- 制作本预览期间未创建或修改任何 Azure 资源，也未发起真实模型调用。本地测试通过不等于部署可用。
