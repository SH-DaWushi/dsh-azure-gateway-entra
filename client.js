/**
 * Azure AI Gateway · Entra — the configuration and sign-in panel this bundle
 * contributes to the DSH Models settings page.
 *
 * Placement: one entry in the `settings.models.footer` list slot, which the
 * shipped Models section renders after the provider rows and the add controls.
 * The native provider cards are closed to third-party namespaces, so this
 * footer is the supported direct page entry; nothing here replaces or
 * re-styles the native page, and the panel owns only its own subtree.
 *
 * Surface gate: management exists only in the packaged DSH desktop client,
 * whose page is served from `dsh-app://app/`. This panel therefore inspects
 * `location.protocol` and, when the page is an ordinary web origin, renders a
 * plain "desktop client only" notice and issues **no** request at all — it does
 * not ask the Host and then report its refusal, because some Host deployments
 * would happily trust a web peer and answer. The Host still refuses on its own;
 * this gate only keeps the browser from trying.
 *
 * Transport: no server, no `fetch`, no storage. The panel calls the plugin's
 * authenticated Host channel through the same Desktop Connection carrier the
 * shell already owns:
 *
 *   ctx.connection.rpc.call('/azure-gateway-entra', 'configure', payload, signal)
 *
 * `payload` is `{ action, ...input }` with `action` one of read, save, import,
 * export, remember-login, sign-in, sign-out, cancel. The carrier answers
 * `{ ok: true, value }` or `{ ok: false, error: { code, message, details } }`.
 * Only recognized error codes become localized UI messages. Free-form
 * error messages and details never reach the panel.
 *
 * Security: access tokens live in Host memory only; refresh credentials can be
 * saved by Windows on this device only after opt-in. The sign-in URL stays in component
 * state and is opened only by an explicit click; nothing is written to browser
 * storage. An export carries no tokens, but it does carry tenant, client and
 * gateway identity, so the UI labels it private configuration.
 *
 * The panel is a plain-JS lazy factory (`window.__ModuleLoader__.load`), the
 * shape the DSH UI template prescribes: no build step, React from the browser
 * module table, side effects only inside `apply`.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-azure-gateway-entra',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace owned by this panel. */
    const NS = 'azure-gateway-entra'
    /** Authenticated Host channel (dedicated, so the shared `/api` owner is untouched). */
    const CHANNEL = '/azure-gateway-entra'
    /** Single endpoint on that channel; every operation is an `action` in the payload. */
    const ENDPOINT = 'configure'
    const SLOT = 'settings.models.footer'
    const PLUGIN_CONFIG_SLOT = 'plugins.bundle.config'
    const SLOT_ID = 'azure-gateway-entra'
    const SLOT_ORDER = 40
    const PORTABLE_VERSION = 1
    const PORTABLE_MAX_BYTES = 256 * 1024
    /** Interval between Host reads while one sign-in is in flight — and only then. */
    const PENDING_POLL_MS = 1500
    /** The packaged desktop shell serves its page from this scheme and host. */
    const DESKTOP_SCHEME = 'dsh-app:'
    const DESKTOP_HOST = 'app'

    /**
     * Complete effort vocabulary. Which protocol accepts which value is the
     * `EFFORTS` table below: `minimal` is accepted by both protocols (the Host's
     * Responses set is a superset of its Chat Completions set) and `max` is
     * Responses-only. Nothing here presets a value: an empty selection means the
     * field is not declared at all.
     */
    const EFFORT_VOCAB = ['none', 'low', 'medium', 'high', 'xhigh', 'minimal', 'max']
    const EFFORTS = {
      'chat-completions': ['none', 'low', 'medium', 'high', 'xhigh', 'minimal'],
      responses: ['none', 'low', 'medium', 'high', 'xhigh', 'minimal', 'max'],
    }

    const GUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
    const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
    const GATEWAY_AUTHORITY = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ai\.gateway\.azure\.com$/
    const GATEWAY_PATH = /^\/[A-Za-z0-9_-]+\/models\/openai\/v1(?:\/(?:chat\/completions|responses))?\/?$/
    const REDIRECT_SEGMENT = /^[A-Za-z0-9._~-]+$/
    const CONTROL = /[\x00-\x1f\x7f-\x9f]/
    const SIGN_IN_HOST = 'login.microsoftonline.com'

    const STRINGS = {
      en: {
        title: 'Azure AI Gateway · Entra',
        managedModels: 'Configure models in Model Providers. Existing legacy models are retained without changes.',
        gatewayPinned: 'To change the tenant, application, or endpoint of a saved gateway, add a new gateway.',
        intro: 'Named gateway connections, their Microsoft Entra sign-in, and the models each one exposes.',
        capabilityHint: 'Capabilities are declarations, not guesses: mark tool support, sampling and reasoning values only after verifying the route behind the alias.',
        securityHint: 'Management and sign-in work only in the packaged DSH desktop client on this machine. By default, credentials stay in memory for this DSH session. Sign-in credentials are never exported.',
        desktopOnly: 'This panel configures a local desktop sign-in, so it works only in the packaged DSH desktop client. Open the same page there to manage connections.',
        loading: 'Loading the saved connections…',
        loadFailed: 'Could not read the saved connections.',
        retry: 'Retry',
        save: 'Save',
        saving: 'Working…',
        revert: 'Revert changes',
        reload: 'Reload',
        dirty: 'Unsaved changes',
        saved: 'Saved.',
        saveNeedsFix: '{count} field(s) need attention before this can be saved.',
        reloginNote: 'Saving reloads the plugin. You may need to sign in again if this gateway has no saved sign-in.',
        conflict: 'This configuration changed elsewhere. Reload it, then re-apply your edits.',
        unavailable: 'Configuration is available only in the packaged DSH desktop client.',
        transport: 'Could not reach the DSH host. Check that the app is still running.',
        protocol: 'The host answered in a shape this panel does not understand.',
        unknown: 'The operation failed (code {code}).',
        unknownNoCode: 'The operation failed.',
        invalidRequest: 'The edit reached the host incomplete. Save again, or reload if it keeps failing.',
        invalidConfig: 'The host refused this configuration. Check the connection fields and keep the JSON under 256 KiB.',
        saveFailed: 'DSH did not save the edit. Reload the settings and try again.',
        connectionUnavailable: 'Save and enable this connection before signing in.',
        signOutFailed: 'Could not sign out of this connection.',
        rememberLogin: 'Remember sign-in on this device',
        rememberOff: 'Off. Signing in only lasts for this DSH session.',
        rememberLoginUnavailable: 'Windows-protected storage is unavailable. Sign-in lasts only for this DSH session.',
        rememberUnavailableOn: 'This option is on, but Windows-protected storage is unavailable. The current DSH session cannot restore a saved sign-in.',
        rememberChecking: 'Checking for a saved sign-in…',
        rememberNotStored: 'On, but there is no confirmed saved sign-in. Sign in again to let Windows save it.',
        rememberStored: 'Windows saved the credential for this gateway. You may still need to sign in again if Microsoft Entra requires it.',
        rememberDraft: 'Save or revert your other edits first.',
        rememberEnabled: 'Remember sign-in is on for this gateway. Sign in to create a saved sign-in.',
        rememberDisabled: 'Remember sign-in is off and the saved sign-in for this gateway was cleared.',
        rememberLoginClearFailed: 'Could not clear the saved sign-in. Remember sign-in was not turned off.',
        rememberLoginChangeRequired: 'Use the Remember sign-in switch first. Turn it off before disabling, deleting, or changing the account or address of a remembered gateway.',
        rememberLoginBusy: 'Wait for the current settings change to finish.',
        signInPending: 'This connection is already waiting for sign-in.',
        alreadySignedIn: 'Sign out before switching accounts.',
        notFound: 'This host does not offer the Azure gateway settings channel.',
        managementFailed: 'Azure gateway settings could not be changed. Reopen the editor and retry.',
        cancelled: 'The operation was cancelled.',
        addConnection: 'Add connection',
        newConnectionHint: 'A new connection stays in this draft until you save.',
        untitled: 'Untitled connection',
        noId: 'no id yet',
        deleteConnection: 'Delete connection',
        deleteConnectionConfirm: 'Delete connection “{name}”? It is removed when you save.',
        deleteModel: 'Delete model',
        deleteModelConfirm: 'Delete model “{name}”? It is removed when you save.',
        confirmDelete: 'Delete',
        cancel: 'Cancel',
        deletedPendingSave: 'Removed from the draft. Save to apply it.',
        discardTitle: 'Discard unsaved changes',
        discardDraft: 'Discard the unsaved changes and reload the saved configuration?',
        discardConfirm: 'Discard and reload',
        connectionId: 'Connection id',
        connectionIdHint: 'Lowercase slug. It becomes the provider route suffix and must stay stable.',
        name: 'Display name',
        enabled: 'Enable this connection\'s model route',
        tenantId: 'Directory (tenant) ID',
        clientId: 'Application (client) ID',
        clientIdHint: 'Public client app id. Leave empty only for the legacy connection.',
        expectedUsername: 'Restrict to account (optional)',
        expectedUsernameHint: 'For example name@example.com. A different account fails the grant.',
        endpoint: 'Gateway address',
        endpointHint: 'HTTPS address on *.ai.gateway.azure.com up to /models/openai/v1, or the full operation URL. No port, query, fragment, or credentials.',
        redirectHost: 'Loopback host',
        redirectPort: 'Loopback port',
        redirectPath: 'Loopback path',
        redirectHint: 'The redirect must match the app registration. Port 0 picks a free port.',
        portHint: '0 picks a free port.',
        pathHint: 'Use “/” unless your app registration uses another path.',
        models: 'Models',
        addModel: 'Add model',
        emptyModels: 'No model yet. Add the route alias you are entitled to use.',
        model: 'Model',
        modelId: 'Route / model ID',
        modelIdHint: 'Stable model ID used by DSH. The gateway receives the wire alias when one is set.',
        modelName: 'Display name',
        modelAlias: 'Wire alias',
        modelAliasHint: 'Optional independent alias for this deployment. Defaults to the route id.',
        apiStyle: 'Protocol',
        apiStyleChat: 'Chat Completions',
        apiStyleResponses: 'Responses',
        apiStyleKeep: 'Switching the protocol keeps every value above; anything the new protocol cannot carry is listed as a problem instead of being removed.',
        toolSupport: 'Tool calls',
        toolUnset: 'Not declared (unknown)',
        toolSupported: 'Verified supported',
        toolUnsupported: 'Unsupported',
        toolHint: 'Undeclared stays unknown — nothing is inferred from the model name. Unsupported refuses a request that carries tools before any network call.',
        reasoningEfforts: 'Reasoning efforts',
        effortsHint: 'Values this route accepts. Unchecked means the field is not offered. “max” belongs to Responses only.',
        effortNotForProtocol: '{effort} is not accepted by {protocol}.',
        defaultEffort: 'Default effort',
        defaultEffortUnset: 'No default',
        contextWindow: 'Context window',
        maxOutputTokens: 'Max output tokens',
        windowHint: '0 leaves the DSH default.',
        temperatureSupport: 'Send temperature',
        stopSupport: 'Send stop',
        stopUnavailable: 'The Responses protocol does not accept stop.',
        account: 'Account',
        statusSignedIn: 'Signed in',
        statusNotSignedIn: 'Not signed in',
        statusPending: 'Waiting for Microsoft sign-in',
        statusNotConfigured: 'Client id missing',
        signedInAs: 'Signed in as {user}',
        signIn: 'Sign in',
        signOut: 'Sign out',
        cancelSignIn: 'Cancel sign-in',
        openSignIn: 'Open Microsoft sign-in',
        reopenSignIn: 'Reopen sign-in page',
        signInOpenUnconfirmed: 'Could not confirm that the sign-in page opened automatically. If it did not open, select “Reopen sign-in page”.',
        requestSignIn: 'Requesting the Microsoft sign-in address…',
        signingIn: 'Waiting for Microsoft sign-in in the browser…',
        signedOut: 'Signed out on this device.',
        accountError: 'Microsoft Entra sign-in did not complete. Try again.',
        tenantMismatch: 'The signed-in tenant differs from the configured tenant.',
        perDeviceNote: 'The Remember sign-in setting and saved sign-ins are not exported or imported. Each device signs in on its own.',
        importExport: 'Import / export',
        importTitle: 'Import a configuration',
        importHint: 'Paste a JSON file exported from another device. Importing only adds connections; an id that already exists makes the whole import fail, and nothing is overwritten.',
        importAction: 'Merge import',
        importPreview: 'Ready to import {count} connection(s): {ids}',
        importConflict: 'These connection ids already exist, so the import would be refused: {ids}',
        importInvalid: 'That is not a valid export file.',
        importVersion: 'Only export version {version} is accepted.',
        importTooLarge: 'That file is larger than the 256 KiB import limit.',
        importDuplicate: 'That file repeats these connection ids: {ids}',
        importDone: 'Imported {count} connection(s).',
        importNeedsSave: 'Save or revert the current changes before importing or exporting.',
        exportTitle: 'Export',
        exportAction: 'Export saved configuration',
        exportHint: 'The export carries no sign-in tokens, but it does carry tenant, client and gateway identity: treat it as private configuration and do not publish it.',
        exportEmpty: 'Nothing has been exported yet.',
        copy: 'Copy',
        copied: 'Copied to the clipboard.',
        copyHint: 'Clipboard access was refused. Select the JSON and copy it manually.',
        noConnections: 'No connection yet.',
        noConnectionsHint: 'Add a connection, fill in its gateway and models, then save to expose its routes.',
        vRequired: 'Required.',
        vTrim: 'Cannot start or end with whitespace.',
        vControl: 'Cannot contain control characters.',
        vGuid: 'Must be a Microsoft Entra UUID.',
        vSlug: 'Must be 1–64 characters of lowercase letters, digits, or hyphens, starting and ending with a letter or digit.',
        vDuplicateId: 'Duplicate id.',
        vClientIdLegacy: 'Only the connection with id “legacy” may leave the client id empty.',
        vEndpoint: 'Must be a clean HTTPS Azure AI Gateway address: *.ai.gateway.azure.com, path up to /models/openai/v1, no port, query, fragment, or credentials.',
        vPort: 'Must be an integer from 0 to 65535.',
        vInteger: 'Must be an integer of 0 or more.',
        vRedirectPath: 'Must be “/” or a plain callback path such as “/callback”.',
        vDefaultEffort: 'The default effort must be one of the checked efforts.',
        vEffortUnsupported: 'Remove the efforts this protocol does not accept, or switch the protocol back.',
        vStopResponses: 'Turn off “Send stop”: the Responses protocol does not accept it.',
      },
      zh: {
        title: 'Azure AI 网关 · Entra',
        managedModels: '请在模型提供商中配置模型。已有旧模型保留，不在此修改。',
        gatewayPinned: '如需更改已保存网关的租户、应用或地址，请新增网关。',
        intro: '按名称管理网关连接、对应的 Microsoft Entra 登录状态，以及每个连接提供的模型。',
        capabilityHint: '能力是声明而非猜测：只有在核实别名背后的实际路由后，才标注工具调用、采样和思考档位。',
        securityHint: '管理与登录仅在本机的 DSH 桌面客户端可用。默认只在内存中保留本次 DSH 会话的登录，登录凭据不会导出。',
        desktopOnly: '此面板配置的是本机桌面登录，因此只在已打包的 DSH 桌面客户端中可用。请在桌面客户端中打开同一页面来管理连接。',
        loading: '正在读取已保存的连接…',
        loadFailed: '无法读取已保存的连接。',
        retry: '重试',
        save: '保存',
        saving: '处理中…',
        revert: '撤销修改',
        reload: '重新读取',
        dirty: '有未保存的修改',
        saved: '已保存。',
        saveNeedsFix: '有 {count} 处需要修正后才能保存。',
        reloginNote: '保存会重新加载插件。没有已保存登录的网关可能需要重新登录。',
        conflict: '配置已在别处修改。请先重新读取，再重新应用你的修改。',
        unavailable: '此配置仅在已打包的 DSH 桌面客户端可用。',
        transport: '无法连接到 DSH 主机，请确认应用仍在运行。',
        protocol: '主机返回了本面板无法识别的响应。',
        unknown: '操作失败（错误码 {code}）。',
        unknownNoCode: '操作失败。',
        invalidRequest: '提交到主机的修改不完整。请再次保存；若持续失败请重新读取。',
        invalidConfig: '主机拒绝了这份配置。请检查连接字段，并让 JSON 保持在 256 KiB 以内。',
        saveFailed: 'DSH 未能保存修改。请重新读取设置后再试。',
        connectionUnavailable: '请先保存并启用该连接，再登录。',
        signOutFailed: '无法退出该连接的登录。',
        rememberLogin: '在本设备记住登录',
        rememberOff: '已关闭。登录只在本次 DSH 会话中保留。',
        rememberLoginUnavailable: 'Windows 受保护的存储不可用。登录只在本次 DSH 会话中保留。',
        rememberUnavailableOn: '此选项已开启，但 Windows 受保护的存储不可用。本次 DSH 会话无法恢复已保存的登录。',
        rememberChecking: '正在检查已保存的登录…',
        rememberNotStored: '已开启，但尚未确认有已保存的登录。请重新登录，让 Windows 保存凭据。',
        rememberStored: 'Windows 已保存此网关的登录凭据。如果 Microsoft Entra 要求验证，仍需重新登录。',
        rememberDraft: '请先保存或撤销其他修改。',
        rememberEnabled: '已为此网关开启记住登录。请登录以保存凭据。',
        rememberDisabled: '已关闭记住登录，并清除了此网关已保存的登录。',
        rememberLoginClearFailed: '未能清除已保存的登录；记住登录未关闭。',
        rememberLoginChangeRequired: '请先使用「在本设备记住登录」开关。停用、删除已记住登录的网关或修改其账号或地址前，请先关闭此选项。',
        rememberLoginBusy: '请等待当前设置操作完成。',
        signInPending: '该连接已在等待登录。',
        alreadySignedIn: '如需切换账号，请先退出登录。',
        notFound: '该主机未提供 Azure 网关设置通道。',
        managementFailed: 'Azure 网关设置未能修改。请重新打开编辑处再试。',
        cancelled: '操作已取消。',
        addConnection: '新增连接',
        newConnectionHint: '新连接只存在于草稿中，保存后才会生效。',
        untitled: '未命名连接',
        noId: '尚未填写 ID',
        deleteConnection: '删除连接',
        deleteConnectionConfirm: '确认删除连接“{name}”？保存后生效。',
        deleteModel: '删除模型',
        deleteModelConfirm: '确认删除模型“{name}”？保存后生效。',
        confirmDelete: '删除',
        cancel: '取消',
        deletedPendingSave: '已从草稿中删除，点击保存后生效。',
        discardTitle: '放弃未保存的修改',
        discardDraft: '放弃未保存的修改并重新读取已保存的配置？',
        discardConfirm: '放弃并重新读取',
        connectionId: '连接 ID',
        connectionIdHint: '小写 slug，会成为提供商路由后缀，创建后应保持稳定。',
        name: '显示名称',
        enabled: '启用此连接的模型路由',
        tenantId: '目录（租户）ID',
        clientId: '应用（客户端）ID',
        clientIdHint: '公共客户端应用 ID。只有 legacy 连接可以留空。',
        expectedUsername: '限定账号（可选）',
        expectedUsernameHint: '例如 name@example.com。其他账号登录会失败。',
        endpoint: '网关地址',
        endpointHint: '填到 /models/openai/v1 为止的 *.ai.gateway.azure.com HTTPS 地址，或完整的操作 URL。不要带端口、查询串、片段或账号信息。',
        redirectHost: '回调主机',
        redirectPort: '回调端口',
        redirectPath: '回调路径',
        redirectHint: '回调必须与应用注册一致。端口 0 表示自动选择空闲端口。',
        portHint: '0 表示自动选择空闲端口。',
        pathHint: '除非应用注册使用了其他路径，否则填“/”。',
        models: '模型',
        addModel: '新增模型',
        emptyModels: '还没有模型。请添加你有权使用的路由别名。',
        model: '模型',
        modelId: '路由 / 模型 ID',
        modelIdHint: 'DSH 使用的稳定模型 ID。设置路由别名后，网关会收到该别名。',
        modelName: '显示名称',
        modelAlias: '路由别名',
        modelAliasHint: '可选的独立别名；留空时沿用路由 ID。',
        apiStyle: '协议',
        apiStyleChat: 'Chat Completions',
        apiStyleResponses: 'Responses',
        apiStyleKeep: '切换协议会保留上面所有取值；新协议无法承载的项会列成问题，而不是被悄悄删除。',
        toolSupport: '工具调用',
        toolUnset: '未声明（未知）',
        toolSupported: '已验证支持',
        toolUnsupported: '不支持',
        toolHint: '未声明即视为未知，不会按模型名推断。声明“不支持”时，带工具的请求会在任何网络请求之前被拒绝。',
        reasoningEfforts: '思考档位',
        effortsHint: '该路由接受的取值。不勾选表示不声明；其中 max 仅适用于 Responses。',
        effortNotForProtocol: '{protocol} 不接受 {effort}。',
        defaultEffort: '默认档位',
        defaultEffortUnset: '不设置',
        contextWindow: '上下文窗口',
        maxOutputTokens: '最大输出 Token',
        windowHint: '0 表示沿用 DSH 默认值。',
        temperatureSupport: '发送 temperature',
        stopSupport: '发送 stop',
        stopUnavailable: 'Responses 协议不接受 stop。',
        account: '账户',
        statusSignedIn: '已登录',
        statusNotSignedIn: '未登录',
        statusPending: '等待 Microsoft 登录',
        statusNotConfigured: '缺少客户端 ID',
        signedInAs: '已登录：{user}',
        signIn: '登录',
        signOut: '退出登录',
        cancelSignIn: '取消登录',
        openSignIn: '打开微软登录页面',
        reopenSignIn: '重新打开登录页面',
        signInOpenUnconfirmed: '无法确认登录页面是否已自动打开。如果浏览器没有打开登录页面，请点击“重新打开登录页面”。',
        requestSignIn: '正在获取微软登录地址…',
        signingIn: '正在等待浏览器中的 Microsoft 登录…',
        signedOut: '已在本设备退出登录。',
        accountError: 'Microsoft Entra 登录未完成，请重试。',
        tenantMismatch: '登录的租户与配置的租户不一致。',
        perDeviceNote: '记住登录的设置与已保存的登录都不会导出或导入。每台设备需单独登录。',
        importExport: '导入 / 导出',
        importTitle: '导入配置',
        importHint: '粘贴从另一台设备导出的 JSON。导入只会新增连接；ID 已存在时整次导入失败，不会覆盖任何已有连接。',
        importAction: '合并导入',
        importPreview: '可以导入 {count} 个连接：{ids}',
        importConflict: '以下连接 ID 已存在，导入会被拒绝：{ids}',
        importInvalid: '这不是有效的导出文件。',
        importVersion: '只接受版本 {version} 的导出文件。',
        importTooLarge: '该文件超过 256 KiB 的导入上限。',
        importDuplicate: '该文件重复了以下连接 ID：{ids}',
        importDone: '已导入 {count} 个连接。',
        importNeedsSave: '请先保存或撤销当前修改，再导入或导出。',
        exportTitle: '导出',
        exportAction: '导出已保存的配置',
        exportHint: '导出不含登录令牌，但包含租户、客户端与网关标识：请按私有配置保管，不要公开分享。',
        exportEmpty: '尚未导出内容。',
        copy: '复制',
        copied: '已复制到剪贴板。',
        copyHint: '无法访问剪贴板，请手动选中 JSON 复制。',
        noConnections: '还没有连接。',
        noConnectionsHint: '新增一个连接，填写网关与模型，保存后即可暴露对应路由。',
        vRequired: '必填。',
        vTrim: '不能以空格开头或结尾。',
        vControl: '不能包含控制字符。',
        vGuid: '必须是 Microsoft Entra UUID。',
        vSlug: '必须是 1–64 位小写字母、数字或连字符，并以字母或数字开头和结尾。',
        vDuplicateId: 'ID 重复。',
        vClientIdLegacy: '只有 ID 为 legacy 的连接可以留空客户端 ID。',
        vEndpoint: '必须是干净的 HTTPS Azure AI Gateway 地址：*.ai.gateway.azure.com，路径到 /models/openai/v1 为止，不带端口、查询串、片段或账号信息。',
        vPort: '必须是 0 到 65535 的整数。',
        vInteger: '必须是大于或等于 0 的整数。',
        vRedirectPath: '必须是“/”或以“/”开头的回调路径，例如“/callback”。',
        vDefaultEffort: '默认档位必须是已勾选的档位之一。',
        vEffortUnsupported: '请去掉该协议不接受的档位，或把协议切回去。',
        vStopResponses: '请关闭“发送 stop”：Responses 协议不接受它。',
      },
    }

    /** Styles for this subtree only; theme tokens keep light/dark and brand changes working. */
    const CSS = [
      '.age-panel{color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;padding:4px 0 24px;min-width:0;overflow-wrap:anywhere}',
      '.age-title{font-size:15px;font-weight:600;margin:0 0 6px}',
      '.age-intro{color:var(--dsw-alias-label-secondary);margin:0 0 6px;max-width:760px}',
      '.age-hint{color:var(--dsw-alias-label-secondary);margin:0;font-size:11px}',
      '.age-muted{color:var(--dsw-alias-label-secondary);margin:0 0 10px}',
      '.age-err{color:var(--dsw-alias-state-error-primary);margin:0;font-size:12px}',
      '.age-warn{color:var(--dsw-alias-state-warn-primary)}',
      '.age-ok{color:var(--dsw-alias-state-success-primary)}',
      '.age-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 10px}',
      '.age-count{color:var(--dsw-alias-label-secondary);font-size:11px}',
      '.age-btn{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:5px 10px;font-size:12px;cursor:pointer;min-width:0;font-family:inherit}',
      '.age-btn:disabled{opacity:.55;cursor:not-allowed}',
      '.age-btn-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}',
      '.age-btn-danger{color:var(--dsw-alias-state-error-primary)}',
      '.age-btn-ghost{background:transparent;border:1px solid transparent;color:var(--dsw-alias-label-secondary);padding:2px 7px}',
      '.age-btn:focus-visible,.age-input:focus-visible,.age-select:focus-visible,.age-textarea:focus-visible,.age-check input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.age-card{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);margin:0 0 10px;min-width:0}',
      '.age-cardhead{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 12px}',
      '.age-cardname{display:flex;flex-direction:column;min-width:0;gap:1px}',
      '.age-name{font-weight:600;overflow-wrap:anywhere}',
      '.age-id{color:var(--dsw-alias-label-secondary);font-size:11px;overflow-wrap:anywhere}',
      '.age-cardbody{border-top:1px solid var(--dsw-alias-border-l1);padding:10px 12px}',
      '.age-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-inline-start:auto}',
      '.age-account{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;margin:0 0 10px}',
      '.age-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px 12px}',
      '.age-field{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.age-label{color:var(--dsw-alias-label-secondary);font-size:11px}',
      '.age-input,.age-select,.age-textarea{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:5px 7px;font-size:12px;box-sizing:border-box;width:100%;min-width:0;font-family:inherit}',
      '.age-input-invalid,.age-select-invalid{border-color:var(--dsw-alias-state-error-primary)}',
      '.age-textarea{min-height:96px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
      '.age-chip{display:inline-flex;align-items:center;gap:6px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:1px 8px;font-size:11px}',
      '.age-chip-ok{color:var(--dsw-alias-state-success-primary)}',
      '.age-chip-warn{color:var(--dsw-alias-state-warn-primary)}',
      '.age-chip-idle{color:var(--dsw-alias-state-idle-primary)}',
      '.age-notice{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:8px 10px;margin:0 0 10px;font-size:12px}',
      '.age-errorbox{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:10px;margin:0 0 10px;display:flex;flex-direction:column;gap:8px}',
      '.age-model{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:10px;margin:10px 0 0;min-width:0;display:flex;flex-direction:column;gap:8px}',
      '.age-modelhead{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
      '.age-modelname{font-weight:600;min-width:0;overflow-wrap:anywhere}',
      '.age-efforts{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center}',
      '.age-check{display:inline-flex;align-items:center;gap:5px;font-size:12px}',
      '.age-check-invalid{color:var(--dsw-alias-state-error-primary)}',
      '.age-confirm{display:flex;flex-wrap:wrap;gap:6px;align-items:center}',
      '.age-spacer{flex:1 1 auto}',
      '@media (max-width:560px){.age-cardhead{align-items:flex-start}.age-actions{margin-inline-start:0}.age-grid{grid-template-columns:1fr}}',
    ].join('\n')

    // ---------------------------------------------------------------------
    // Small pure helpers: no DOM, no network, no storage.
    // ---------------------------------------------------------------------

    let keySeq = 0
    function nextKey() {
      keySeq += 1
      return 'k' + keySeq
    }

    function isRecord(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    function textOf(value) {
      return typeof value === 'string' ? value : ''
    }

    function boolOf(value) {
      return value === true
    }

    function numberOf(value, fallback) {
      if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : fallback
      if (typeof value !== 'string') return fallback
      const trimmed = value.trim()
      if (trimmed === '') return 0
      if (!/^[0-9]+$/.test(trimmed)) return fallback
      const parsed = Number(trimmed)
      return Number.isSafeInteger(parsed) ? parsed : fallback
    }

    function interpolate(template, params) {
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match)
    }

    function detectLanguage() {
      try {
        const language = globalThis.navigator && globalThis.navigator.language
        return typeof language === 'string' && language.toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en'
      } catch {
        return 'en'
      }
    }

    /** Stand-alone translator used when the Client locale service is unavailable. */
    function localTranslate(key, params) {
      const dict = STRINGS[detectLanguage()] || STRINGS.en
      const template = dict[key] !== undefined ? dict[key] : (STRINGS.en[key] !== undefined ? STRINGS.en[key] : key)
      return interpolate(template, params)
    }

    /**
     * Whether this page is the packaged desktop shell's page (`dsh-app://app/`).
     * Only that surface may manage a local sign-in; a served web page shows the
     * notice instead and never touches the Host channel.
     */
    function isDesktopSurface(locationLike) {
      const target = locationLike === undefined ? globalThis.location : locationLike
      try {
        if (!target || typeof target.protocol !== 'string' || target.protocol !== DESKTOP_SCHEME) return false
        // The reference surface is exactly `dsh-app://app/`; anything else on the
        // scheme is not the packaged shell we were told to serve.
        const host = typeof target.host === 'string' ? target.host : (typeof target.hostname === 'string' ? target.hostname : '')
        return host === DESKTOP_HOST
      } catch {
        return false
      }
    }

    function revisionOf(value) {
      if (!isRecord(value)) return ''
      const revision = value.revision
      if (typeof revision === 'string') return revision
      if (typeof revision === 'number' && Number.isFinite(revision)) return String(revision)
      return ''
    }

    function isSnapshot(value) {
      return isRecord(value) && Array.isArray(value.connections) && revisionOf(value) !== ''
    }

    function accountsOf(value) {
      return isRecord(value) && isRecord(value.accounts) ? value.accounts : {}
    }

    /** Read account facts only when they match the editable configuration's revision. */
    function accountUpdate(expectedRevision, next) {
      if (!isSnapshot(next) || expectedRevision === undefined) return { kind: 'ignore' }
      if (revisionOf(next) !== expectedRevision) return { kind: 'conflict' }
      return { kind: 'accounts', accounts: accountsOf(next) }
    }

    function accountOf(accounts, connection) {
      const id = textOf(connection && connection.id).trim()
      if (id === '') return null
      const account = accounts[id]
      return isRecord(account) ? account : null
    }

    function rememberLoginView(connection, account) {
      const checked = connection.rememberLogin === true
      const available = account?.rememberLoginAvailable === true
      const status = account?.rememberLoginStatus
      if (account?.configured === false) {
        return { checked, canToggle: connection.persisted === true && checked, copy: 'connectionUnavailable' }
      }
      const onCopy = !available || status === 'unavailable' ? 'rememberUnavailableOn'
        : status === 'checking' ? 'rememberChecking' : status === 'stored' ? 'rememberStored' : 'rememberNotStored'
      return { checked, canToggle: connection.persisted === true && (checked || available),
        copy: checked ? onCopy : available ? 'rememberOff' : 'rememberLoginUnavailable' }
    }

    function openAuthorization(url) {
      let parsed
      try { parsed = new URL(String(url)) } catch { return 'invalid' }
      if (parsed.protocol !== 'https:' || parsed.hostname !== SIGN_IN_HOST || parsed.port !== ''
        || parsed.username || parsed.password || parsed.hash
        || !/^\/[0-9a-f-]{36}\/oauth2\/v2\.0\/authorize$/i.test(parsed.pathname)) return 'invalid'
      let opened
      try { opened = globalThis.open(parsed.href, '_blank', 'noopener,noreferrer') } catch { return 'unconfirmed' }
      // The desktop shell can forward the URL externally without returning a window.
      if (opened == null) return 'unconfirmed'
      try {
        if (typeof opened.focus === 'function') opened.focus()
      } catch {
        // The window opened even if it cannot be focused from this page.
      }
      return 'opened'
    }

    async function requestSignIn(attempts, connectionId, call, signal) {
      const attempt = { id: connectionId, accepted: false }
      attempts.set(connectionId, attempt)
      const result = await call('sign-in', { id: connectionId }, signal)
      if (attempts.get(connectionId) === attempt) {
        if (!signal.aborted && result.ok && isSnapshot(result.value)) attempt.accepted = true
        else attempts.delete(connectionId)
      }
      return { result, attempt }
    }

    /** A snapshot may only consume the accepted click it was requested for. */
    function autoOpenSignIn(attempts, attempt, accounts, onUnconfirmed) {
      if (!attempt.accepted || attempts.get(attempt.id) !== attempt) return
      const account = accounts[attempt.id]
      if (account?.pending !== true) {
        attempts.delete(attempt.id)
        return
      }
      const url = account.authorizationUrl
      if (typeof url !== 'string' || url === '') return
      attempts.delete(attempt.id)
      if (openAuthorization(url) === 'unconfirmed') onUnconfirmed(attempt.id)
    }

    function signInPageCopy(waiting, unconfirmed, t) {
      return {
        button: t(waiting && !unconfirmed ? 'openSignIn' : 'reopenSignIn'),
        warning: unconfirmed ? t('signInOpenUnconfirmed') : null,
      }
    }

    function shortList(values) {
      const joined = values.join(', ')
      return joined.length > 300 ? joined.slice(0, 297) + '…' : joined
    }

    function effortLabels(apiStyle) {
      return EFFORTS[apiStyle] || EFFORTS['chat-completions']
    }

    /** Every effort visible for one model: the protocol's set plus any leftover the draft still holds. */
    function visibleEfforts(model) {
      const allowed = effortLabels(model.apiStyle)
      return EFFORT_VOCAB.filter(effort => allowed.indexOf(effort) !== -1 || model.efforts.indexOf(effort) !== -1)
    }

    function pathConnection(connectionKey, field) {
      return connectionKey + '.c.' + field
    }

    /** Field name to locale key, so a validation summary can name the field it means. */
    const FIELD_LABELS = {
      id: 'connectionId', name: 'name', tenantId: 'tenantId', clientId: 'clientId',
      expectedUsername: 'expectedUsername', endpoint: 'endpoint', redirectHost: 'redirectHost',
      redirectPort: 'redirectPort', redirectPath: 'redirectPath', models: 'models', alias: 'modelAlias',
      efforts: 'reasoningEfforts', defaultEffort: 'defaultEffort', contextWindow: 'contextWindow',
      maxOutputTokens: 'maxOutputTokens', stopSupport: 'stopSupport',
    }

    function pathModel(connectionKey, modelKey, field) {
      return connectionKey + '.' + modelKey + '.' + field
    }

    // ---------------------------------------------------------------------
    // Draft <-> payload mapping.
    // ---------------------------------------------------------------------

    function toModelDraft(raw) {
      const source = isRecord(raw) ? raw : {}
      const apiStyle = source.apiStyle === 'responses' ? 'responses' : 'chat-completions'
      const declared = Array.isArray(source.reasoningEfforts) ? source.reasoningEfforts.filter(effort => typeof effort === 'string') : []
      const legacy = textOf(source.reasoningEffort)
      const requested = declared.length > 0 ? declared : (legacy === '' ? [] : [legacy])
      // Kept in vocabulary order, never pruned: a value the protocol cannot
      // carry surfaces as a validation problem instead of disappearing.
      const efforts = EFFORT_VOCAB.filter(effort => requested.indexOf(effort) !== -1)
      const requestedDefault = textOf(source.defaultReasoningEffort) || legacy
      return {
        key: nextKey(),
        persisted: true,
        id: textOf(source.id),
        name: textOf(source.name),
        alias: textOf(source.alias),
        apiStyle,
        toolSupport: source.toolSupport === 'supported' || source.toolSupport === 'unsupported' ? source.toolSupport : '',
        efforts,
        defaultEffort: efforts.indexOf(requestedDefault) === -1 ? '' : requestedDefault,
        legacyEffort: legacy,
        temperatureSupport: boolOf(source.temperatureSupport),
        stopSupport: boolOf(source.stopSupport),
        contextWindow: String(numberOf(source.contextWindow, 0)),
        maxOutputTokens: String(numberOf(source.maxOutputTokens, 0)),
      }
    }

    function toConnectionDraft(raw) {
      const source = isRecord(raw) ? raw : {}
      const models = Array.isArray(source.models) ? source.models.filter(isRecord).map(toModelDraft) : []
      return {
        key: nextKey(),
        persisted: true,
        id: textOf(source.id),
        name: textOf(source.name),
        enabled: source.enabled !== false,
        rememberLogin: source.rememberLogin === true,
        tenantId: textOf(source.tenantId),
        clientId: textOf(source.clientId),
        expectedUsername: textOf(source.expectedUsername),
        endpoint: textOf(source.endpoint),
        redirectHost: source.redirectHost === '127.0.0.1' ? '127.0.0.1' : 'localhost',
        redirectPort: String(numberOf(source.redirectPort, 0)),
        redirectPath: textOf(source.redirectPath) || '/',
        models,
      }
    }

    /** Build the editable draft from a Host snapshot; derived fields are intentionally dropped. */
    function draftFromValue(value) {
      const list = isRecord(value) && Array.isArray(value.connections) ? value.connections : []
      return { revision: revisionOf(value), connections: list.filter(isRecord).map(toConnectionDraft) }
    }

    function blankModel() {
      return {
        key: nextKey(), id: '', name: '', alias: '', apiStyle: 'chat-completions', toolSupport: '',
        efforts: [], defaultEffort: '', legacyEffort: '', temperatureSupport: false, stopSupport: false,
        contextWindow: '0', maxOutputTokens: '0',
      }
    }

    function blankConnection() {
      return {
        key: nextKey(), id: '', name: '', enabled: true, rememberLogin: false, tenantId: '', clientId: '', expectedUsername: '',
        endpoint: '', redirectHost: 'localhost', redirectPort: '0', redirectPath: '/', models: [blankModel()],
      }
    }

    /**
     * A connection to add while the panel is in its native-auth mode.
     *
     * Models live in Model Providers there and the panel hides their editor, so a
     * drafted model would be an unfixable validation failure. Reusing an existing
     * ID keeps its stored models; a new ID starts with none, which the Host keeps
     * for continuity with the routes the standalone adapter already serves.
     */
    function blankConnectionFor(nativeAuth) {
      const blank = blankConnection()
      return nativeAuth ? { ...blank, models: [] } : blank
    }

    /**
     * Normalize a draft into the Host's editable connection shape. No derived
     * field is emitted, and no declared value is dropped: an effort the chosen
     * protocol cannot carry still travels, because validation refuses the save
     * first. A legacy `reasoningEffort` survives only while it still agrees with
     * the chosen default, which is the one combination the Host rejects when both
     * are present.
     */
    function payloadConnections(connections) {
      const out = []
      for (const connection of connections) {
        const models = []
        for (const model of connection.models) {
          const apiStyle = model.apiStyle === 'responses' ? 'responses' : 'chat-completions'
          const efforts = EFFORT_VOCAB.filter(effort => model.efforts.indexOf(effort) !== -1)
          const defaultEffort = efforts.indexOf(model.defaultEffort) === -1 ? undefined : model.defaultEffort
          const id = model.id.trim()
          const entry = {
            id,
            name: model.name.trim(),
            apiStyle,
            reasoningEfforts: efforts,
            temperatureSupport: model.temperatureSupport === true,
            stopSupport: model.stopSupport === true,
            contextWindow: numberOf(model.contextWindow, 0),
            maxOutputTokens: numberOf(model.maxOutputTokens, 0),
          }
          const alias = model.alias.trim()
          if (alias !== '' && alias !== id) entry.alias = alias
          if (model.toolSupport === 'supported' || model.toolSupport === 'unsupported') entry.toolSupport = model.toolSupport
          if (defaultEffort !== undefined) {
            entry.defaultReasoningEffort = defaultEffort
            if (model.legacyEffort !== '' && model.legacyEffort === defaultEffort) entry.reasoningEffort = defaultEffort
          }
          models.push(entry)
        }
        const entry = {
          id: connection.id.trim(),
          name: connection.name.trim(),
          enabled: connection.enabled === true,
          tenantId: connection.tenantId.trim(),
          clientId: connection.clientId.trim(),
          endpoint: connection.endpoint.trim(),
          redirectHost: connection.redirectHost === '127.0.0.1' ? '127.0.0.1' : 'localhost',
          redirectPort: numberOf(connection.redirectPort, 0),
          redirectPath: connection.redirectPath.trim() === '' ? '/' : connection.redirectPath.trim(),
          models,
        }
        const expectedUsername = connection.expectedUsername.trim()
        if (expectedUsername !== '') entry.expectedUsername = expectedUsername
        out.push(entry)
      }
      return out
    }

    // ---------------------------------------------------------------------
    // Client-side validation. The Host validates again; this pass exists so a
    // typo never becomes a failed round trip, and so every message points at
    // exactly one field. Messages name fields, never the offending value.
    // ---------------------------------------------------------------------

    function endpointProblem(value) {
      if (value === '') return 'vRequired'
      if (value !== value.trim()) return 'vTrim'
      if (CONTROL.test(value)) return 'vControl'
      const match = /^https:\/\/([^/?#]+)(\/[^?#]*)$/i.exec(value)
      if (match === null) return 'vEndpoint'
      const authority = match[1]
      const path = match[2]
      if (authority.indexOf(':') !== -1 || authority.indexOf('@') !== -1) return 'vEndpoint'
      if (authority !== authority.toLowerCase() || authority.length > 253) return 'vEndpoint'
      if (!GATEWAY_AUTHORITY.test(authority)) return 'vEndpoint'
      if (!GATEWAY_PATH.test(path)) return 'vEndpoint'
      return undefined
    }

    function numericProblem(value, max) {
      const text = typeof value === 'string' ? value.trim() : String(value === undefined ? '' : value)
      if (text === '') return undefined
      if (!/^[0-9]+$/.test(text)) return max === 65535 ? 'vPort' : 'vInteger'
      const parsed = Number(text)
      if (!Number.isSafeInteger(parsed) || parsed > max) return max === 65535 ? 'vPort' : 'vInteger'
      return undefined
    }

    function redirectPathOk(value) {
      const text = value.trim()
      if (text === '/' || text === '') return true
      if (text !== value || text.length > 128 || text.charAt(0) !== '/') return false
      return text.slice(1).split('/').every(segment =>
        segment !== '.' && segment !== '..' && REDIRECT_SEGMENT.test(segment))
    }

    function validateDraft(connections) {
      const issues = Object.create(null)
      const set = (path, key) => { if (issues[path] === undefined) issues[path] = key }
      const seenConnections = new Set()
      for (const connection of connections) {
        const at = field => pathConnection(connection.key, field)
        const id = connection.id.trim()
        if (id === '') set(at('id'), 'vRequired')
        else if (id !== connection.id) set(at('id'), 'vTrim')
        else if (!SLUG.test(id)) set(at('id'), 'vSlug')
        else if (seenConnections.has(id)) set(at('id'), 'vDuplicateId')
        else seenConnections.add(id)

        const name = connection.name.trim()
        if (name === '') set(at('name'), 'vRequired')
        else if (name !== connection.name) set(at('name'), 'vTrim')
        else if (CONTROL.test(name)) set(at('name'), 'vControl')

        const tenant = connection.tenantId.trim()
        if (tenant === '') set(at('tenantId'), 'vRequired')
        else if (tenant !== connection.tenantId || CONTROL.test(tenant)) set(at('tenantId'), 'vTrim')
        else if (!GUID.test(tenant)) set(at('tenantId'), 'vGuid')

        const client = connection.clientId.trim()
        if (client === '') {
          if (id !== 'legacy') set(at('clientId'), 'vClientIdLegacy')
        } else if (client !== connection.clientId || CONTROL.test(client)) set(at('clientId'), 'vTrim')
        else if (!GUID.test(client)) set(at('clientId'), 'vGuid')

        const expected = connection.expectedUsername
        if (expected !== '') {
          if (expected !== expected.trim()) set(at('expectedUsername'), 'vTrim')
          else if (CONTROL.test(expected)) set(at('expectedUsername'), 'vControl')
        }

        const endpoint = endpointProblem(connection.endpoint)
        if (endpoint !== undefined) set(at('endpoint'), endpoint)

        const port = numericProblem(connection.redirectPort, 65535)
        if (port !== undefined) set(at('redirectPort'), port)
        if (!redirectPathOk(connection.redirectPath)) set(at('redirectPath'), 'vRedirectPath')

        const seenModels = new Set()
        for (const model of connection.models) {
          const mat = field => pathModel(connection.key, model.key, field)
          const modelId = model.id.trim()
          if (modelId === '') set(mat('id'), 'vRequired')
          else if (modelId !== model.id) set(mat('id'), 'vTrim')
          else if (CONTROL.test(modelId)) set(mat('id'), 'vControl')
          else if (seenModels.has(modelId)) set(mat('id'), 'vDuplicateId')
          else seenModels.add(modelId)

          const modelName = model.name.trim()
          if (modelName === '') set(mat('name'), 'vRequired')
          else if (modelName !== model.name) set(mat('name'), 'vTrim')
          else if (CONTROL.test(modelName)) set(mat('name'), 'vControl')

          if (model.alias !== '' && (model.alias !== model.alias.trim() || CONTROL.test(model.alias))) {
            set(mat('alias'), 'vTrim')
          }
          // Cross-protocol leftovers are reported, never removed silently.
          const allowed = effortLabels(model.apiStyle)
          if (model.efforts.some(effort => allowed.indexOf(effort) === -1)) set(mat('efforts'), 'vEffortUnsupported')
          if (model.defaultEffort !== '' && model.efforts.indexOf(model.defaultEffort) === -1) {
            set(mat('defaultEffort'), 'vDefaultEffort')
          }
          if (numericProblem(model.contextWindow, Number.MAX_SAFE_INTEGER) !== undefined) set(mat('contextWindow'), 'vInteger')
          if (numericProblem(model.maxOutputTokens, Number.MAX_SAFE_INTEGER) !== undefined) set(mat('maxOutputTokens'), 'vInteger')
          if (model.apiStyle === 'responses' && model.stopSupport === true) set(mat('stopSupport'), 'vStopResponses')
        }
      }
      return issues
    }

    // ---------------------------------------------------------------------
    // Portable-configuration preview. The Host performs the merge; this preview
    // exists so a conflict is shown before anything is sent.
    // ---------------------------------------------------------------------

    function utf8Length(text) {
      try {
        if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length
      } catch {
        // fall through to the UTF-16 upper bound
      }
      return text.length * 3
    }

    function parsePortableDocument(text) {
      const source = typeof text === 'string' ? text.trim() : ''
      if (source === '') return { ok: false, reason: 'invalid' }
      if (utf8Length(source) > PORTABLE_MAX_BYTES) return { ok: false, reason: 'tooLarge' }
      let parsed
      try {
        parsed = JSON.parse(source)
      } catch {
        return { ok: false, reason: 'invalid' }
      }
      if (!isRecord(parsed) || !Array.isArray(parsed.connections)) return { ok: false, reason: 'invalid' }
      if (parsed.version !== PORTABLE_VERSION) return { ok: false, reason: 'version' }
      const ids = []
      for (const entry of parsed.connections) {
        if (!isRecord(entry) || typeof entry.id !== 'string' || !SLUG.test(entry.id)
            || Object.prototype.hasOwnProperty.call(entry, 'rememberLogin')) return { ok: false, reason: 'invalid' }
        ids.push(entry.id)
      }
      const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index)
      return { ok: true, ids, duplicates: Array.from(new Set(duplicates)), count: ids.length }
    }

    /** The export operation answers with the JSON text; tolerate a wrapped value too. */
    function exportTextOf(value) {
      if (typeof value === 'string') return value
      if (isRecord(value)) {
        if (typeof value.document === 'string') return value.document
        if (typeof value.json === 'string') return value.json
      }
      return undefined
    }

    // ---------------------------------------------------------------------
    // Transport. One wrapper around the authenticated Connection channel so a
    // future change to the carrier touches exactly one function.
    // ---------------------------------------------------------------------

    const FIXED_ERRORS = Object.freeze({
      conflict: 'conflict',
      stale: 'conflict',
      revision: 'conflict',
      unavailable: 'unavailable',
      'desktop-only': 'unavailable',
      transport: 'transport',
      protocol: 'protocol',
      aborted: 'cancelled',
      'invalid-request': 'invalidRequest',
      'invalid-config': 'invalidConfig',
      'save-failed': 'saveFailed',
      'connection-unavailable': 'connectionUnavailable',
      'sign-out-failed': 'signOutFailed',
      'remember-login-unavailable': 'rememberLoginUnavailable',
      'remember-login-clear-failed': 'rememberLoginClearFailed',
      'remember-login-change-required': 'rememberLoginChangeRequired',
      'remember-login-busy': 'rememberLoginBusy',
      'sign-in-pending': 'signInPending',
      'already-signed-in': 'alreadySignedIn',
      'not-found': 'notFound',
      'management-failed': 'managementFailed',
    })

    /**
     * Build the caller for one surface.
     * @param connection the injected Connection carrier, or undefined
     * @param allowed whether this page may talk to the Host at all
     * @returns `call(action, input, signal)` resolving the carrier envelope
     */
    function makeCall(connection, allowed) {
      return async function call(action, input, signal) {
        if (allowed === false) return { ok: false, error: { code: 'unavailable', message: '', details: {} } }
        const payload = { ...(isRecord(input) ? input : {}), action }
        const rpc = connection && connection.rpc
        if (!rpc || typeof rpc.call !== 'function') {
          return { ok: false, error: { code: 'unavailable', message: '', details: {} } }
        }
        let result
        try {
          result = await rpc.call(CHANNEL, ENDPOINT, payload, signal)
        } catch {
          // A carrier rejection can quote a URL or a filesystem path, so its
          // text never reaches the UI: only the classified code does.
          if (signal && signal.aborted) return { ok: false, error: { code: 'aborted', message: '', details: {} } }
          return { ok: false, error: { code: 'transport', message: '', details: {} } }
        }
        if (!isRecord(result)) return { ok: false, error: { code: 'protocol', message: '', details: {} } }
        if (result.ok === true) return { ok: true, value: result.value }
        const code = result.error?.code
        return {
          ok: false,
          error: { code: typeof code === 'string' && Object.hasOwn(FIXED_ERRORS, code) ? code : 'unknown' },
        }
      }
    }

    /** Fixed copy only; unclassified errors can contain private paths or credentials. */
    function errorCopy(error, t) {
      const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
      return t(Object.hasOwn(FIXED_ERRORS, code) ? FIXED_ERRORS[code] : 'unknownNoCode')
    }

    // ---------------------------------------------------------------------
    // Field renderers. Plain functions (not components) so their identity never
    // remounts an input while the user types.
    // ---------------------------------------------------------------------

    function fieldHint(id, issue, hint) {
      if (issue !== undefined) return h('span', { className: 'age-err', id: id + '-issue' }, issue)
      if (hint === undefined) return null
      return h('span', { className: 'age-hint', id: id + '-hint' }, hint)
    }

    function describedBy(id, issue, hint) {
      return issue !== undefined ? id + '-issue' : (hint === undefined ? undefined : id + '-hint')
    }

    function textField(options) {
      const id = options.id
      const invalid = options.issue !== undefined
      return h('div', { className: 'age-field' },
        h('label', { className: 'age-label', htmlFor: id }, options.label),
        h('input', {
          id,
          className: invalid ? 'age-input age-input-invalid' : 'age-input',
          type: options.type || 'text',
          value: options.value === undefined ? '' : String(options.value),
          placeholder: options.placeholder,
          maxLength: options.maxLength,
          inputMode: options.inputMode,
          readOnly: options.readOnly,
          disabled: options.disabled === true,
          'aria-invalid': invalid ? 'true' : undefined,
          'aria-describedby': describedBy(id, options.issue, options.hint),
          onChange: event => options.onChange(event.target.value),
        }),
        fieldHint(id, options.issue, options.hint),
      )
    }

    function selectField(options) {
      const id = options.id
      const invalid = options.issue !== undefined
      return h('div', { className: 'age-field' },
        h('label', { className: 'age-label', htmlFor: id }, options.label),
        h('select', {
          id,
          className: invalid ? 'age-select age-select-invalid' : 'age-select',
          value: options.value,
          disabled: options.disabled === true,
          'aria-invalid': invalid ? 'true' : undefined,
          'aria-describedby': describedBy(id, options.issue, options.hint),
          onChange: event => options.onChange(event.target.value),
        }, options.options.map(option => h('option', { key: option.value, value: option.value }, option.label))),
        fieldHint(id, options.issue, options.hint),
      )
    }

    function checkField(options) {
      const id = options.id
      const invalid = options.issue !== undefined
      const note = invalid
        ? h('span', { className: 'age-err', id: id + '-issue' }, options.issue)
        : (options.hint === undefined ? null : h('span', { className: 'age-hint', id: id + '-hint' }, options.hint))
      return h('span', { className: 'age-field' },
        h('label', { className: invalid ? 'age-check age-check-invalid' : 'age-check', htmlFor: id },
          h('input', {
            id,
            type: 'checkbox',
            checked: options.checked === true,
            disabled: options.disabled === true,
            'aria-invalid': invalid ? 'true' : undefined,
            'aria-describedby': invalid ? id + '-issue' : options.hint === undefined ? undefined : id + '-hint',
            onChange: event => options.onChange(event.target.checked),
          }),
          h('span', null, options.label)),
        note,
      )
    }

    // ---------------------------------------------------------------------
    // The panel.
    // ---------------------------------------------------------------------

    function Panel(props) {
      const call = props.call
      const t = typeof props.t === 'function' ? props.t : localTranslate
      const locale = props.locale
      const allowed = props.allowed !== false

      const rawId = typeof React.useId === 'function' ? React.useId() : 'age'
      const uid = String(rawId).replace(/[^A-Za-z0-9_-]/g, '') || 'age'

      const [server, setServer] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [phase, setPhase] = React.useState(allowed ? 'loading' : 'blocked')
      const [failure, setFailure] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [waiting, setWaiting] = React.useState('')
      const [unconfirmedSignIns, setUnconfirmedSignIns] = React.useState(() => new Set())
      const [notice, setNotice] = React.useState(null)
      const [issues, setIssues] = React.useState(null)
      const [openKey, setOpenKey] = React.useState('')
      const [confirm, setConfirm] = React.useState(null)
      const [dirty, setDirty] = React.useState(false)
      const [toolsOpen, setToolsOpen] = React.useState(false)
      const [importText, setImportText] = React.useState('')
      const [exportText, setExportText] = React.useState('')
      const [focusTick, setFocusTick] = React.useState(0)
      const [langTick, setLangTick] = React.useState(0)
      /** A background read saw a revision this draft was not built from. */
      const [externalChange, setExternalChange] = React.useState(false)

      const rootRef = React.useRef(null)
      const abortRef = React.useRef(null)
      const autoOpenRef = React.useRef(new Map())
      const draftRef = React.useRef(null)
      draftRef.current = draft
      // Referenced so a locale switch re-renders even when `t` reads the active
      // language lazily at call time.
      void langTick

      const track = () => {
        if (abortRef.current !== null) abortRef.current.abort()
        const controller = new AbortController()
        abortRef.current = controller
        return controller
      }

      // Re-render on a locale switch: host copy is looked up per call.
      React.useEffect(() => {
        if (!locale || typeof locale.subscribe !== 'function') return undefined
        const stop = locale.subscribe(() => setLangTick(value => value + 1))
        return typeof stop === 'function' ? stop : undefined
      }, [])

      // Validation failures focus the first field that needs attention.
      React.useEffect(() => {
        if (focusTick === 0) return
        const root = rootRef.current
        if (!root || typeof root.querySelector !== 'function') return
        const target = root.querySelector('[aria-invalid="true"]')
        if (target && typeof target.focus === 'function') target.focus()
      }, [focusTick])

      /**
       * Merge only the account facts of one Host answer.
       *
       * Deliberately touches neither the draft's revision nor the cached
       * configuration: a background read that happens to see a newer revision
       * must never let this panel save the draft it is still editing as if that
       * draft were built on the newer configuration. A differing revision is
       * recorded as `externalChange` instead, and the user has to reload.
       */
      const applyAccounts = (next, attempts = []) => {
        const update = accountUpdate(draftRef.current?.revision, next)
        if (update.kind === 'conflict') {
          autoOpenRef.current.clear()
          setExternalChange(true)
        }
        if (update.kind === 'accounts') {
          setServer(previous => previous === null ? previous : { ...previous, accounts: update.accounts })
          setUnconfirmedSignIns(previous => {
            const pending = [...previous].filter(id => update.accounts[id]?.pending === true)
            return pending.length === previous.size ? previous : new Set(pending)
          })
          for (const attempt of attempts) {
            autoOpenSignIn(autoOpenRef.current, attempt, update.accounts, id => {
              setUnconfirmedSignIns(previous => new Set([...previous, id]))
            })
          }
        }
      }

      /** Apply one complete Host snapshot; this is the only path that moves the draft's revision. */
      const applyComplete = (next, expandConnectionId) => {
        const revision = revisionOf(next)
        if (!isSnapshot(next) || revision === '') return false
        if (draftRef.current?.revision !== revision) {
          autoOpenRef.current.clear()
          setUnconfirmedSignIns(new Set())
        }
        setServer({
          revision,
          connections: Array.isArray(next.connections) ? next.connections : [],
          accounts: accountsOf(next),
          nativeAuth: next.nativeAuth === true,
        })
        const nextDraft = draftFromValue(next)
        setDraft(nextDraft)
        if (expandConnectionId !== undefined) setOpenKey(nextDraft.connections.find(item => item.id === expandConnectionId)?.key ?? '')
        setIssues(null)
        setDirty(false)
        setExternalChange(false)
        setPhase('ready')
        setFailure(null)
        return true
      }

      const reload = async () => {
        const controller = track()
        setBusy('reload')
        const result = await call('read', {}, controller.signal)
        if (controller.signal.aborted) return false
        setBusy('')
        if (result.ok && applyComplete(result.value)) {
          setNotice(null)
          return true
        }
        const error = result.ok ? { code: 'protocol' } : result.error
        if (phase !== 'ready') {
          setFailure(error)
          setPhase('error')
        } else setNotice({ kind: 'error', text: errorCopy(error, t) })
        return false
      }

      // Initial read — only on a surface this panel is allowed to use.
      React.useEffect(() => {
        if (!allowed) return undefined
        const controller = new AbortController()
        let live = true
        call('read', {}, controller.signal).then(result => {
          if (!live) return
          if (result.ok && applyComplete(result.value)) return
          setFailure(result.ok ? { code: 'protocol', message: '' } : result.error)
          setPhase('error')
        })
        return () => {
          live = false
          controller.abort()
        }
      }, [])

      const connections = draft === null ? [] : draft.connections
      const accounts = accountsOf(server)
      const saving = busy === 'save' || busy === 'import' || busy === 'reload' || busy === 'remember-login'

      // Poll only while interactive sign-in or protected-store restoration is in flight.
      // The pending reads also let the sign-in URL appear before the browser flow ends.
      const pendingIds = Object.keys(accounts).filter(id => isRecord(accounts[id])
        && (accounts[id].pending === true || accounts[id].rememberLoginStatus === 'checking'))
      const pollKey = (waiting === '' ? '' : 'w:' + waiting) + '|' + pendingIds.join(',')
      const liveRef = React.useRef({})
      liveRef.current = { call, applyAccounts }
      React.useEffect(() => {
        if (!allowed || externalChange || pollKey === '|') return undefined
        const controller = new AbortController()
        let active = true
        let timer
        const tick = async () => {
          if (!active) return
          const current = liveRef.current
          const attempts = [...autoOpenRef.current.values()].filter(attempt => attempt.accepted)
          const result = await current.call('read', {}, controller.signal)
          if (!active) return
          if (result.ok) current.applyAccounts(result.value, attempts)
          timer = setTimeout(tick, PENDING_POLL_MS)
        }
        timer = setTimeout(tick, PENDING_POLL_MS)
        return () => {
          active = false
          clearTimeout(timer)
          controller.abort()
        }
      }, [pollKey, externalChange, busy])

      // Abort any in-flight request when the panel unmounts.
      React.useEffect(() => () => {
        autoOpenRef.current.clear()
        if (abortRef.current !== null) abortRef.current.abort()
      }, [])

      const editConnection = (key, patch) => {
        setDraft(previous => previous === null ? previous : {
          ...previous,
          connections: previous.connections.map(connection => connection.key === key ? { ...connection, ...patch } : connection),
        })
        setDirty(true)
        setNotice(null)
      }

      const editModel = (connectionKey, modelKey, patch) => {
        setDraft(previous => previous === null ? previous : {
          ...previous,
          connections: previous.connections.map(connection => connection.key !== connectionKey ? connection : {
            ...connection,
            models: connection.models.map(model => model.key === modelKey ? { ...model, ...patch } : model),
          }),
        })
        setDirty(true)
        setNotice(null)
      }

      const clearIssue = path => setIssues(previous => {
        if (previous === null || previous[path] === undefined) return previous
        const next = { ...previous }
        delete next[path]
        return next
      })

      const bindConnection = (key, field) => value => {
        editConnection(key, { [field]: value })
        clearIssue(pathConnection(key, field))
      }

      const bindModel = (connectionKey, modelKey, field) => value => {
        editModel(connectionKey, modelKey, { [field]: value })
        clearIssue(pathModel(connectionKey, modelKey, field))
      }

      const addConnection = () => {
        const connection = blankConnectionFor(server !== null && server.nativeAuth === true)
        setDraft(previous => previous === null ? previous : { ...previous, connections: [...previous.connections, connection] })
        setOpenKey(connection.key)
        setDirty(true)
        setIssues(null)
        setConfirm(null)
        setNotice({ kind: 'info', text: t('newConnectionHint') })
      }

      const addModel = connectionKey => {
        setDraft(previous => previous === null ? previous : {
          ...previous,
          connections: previous.connections.map(connection => connection.key === connectionKey
            ? { ...connection, models: [...connection.models, blankModel()] }
            : connection),
        })
        setDirty(true)
        setIssues(null)
        setNotice(null)
        setConfirm(null)
      }

      const removeModel = (connectionKey, modelKey) => {
        setDraft(previous => previous === null ? previous : {
          ...previous,
          connections: previous.connections.map(connection => connection.key === connectionKey
            ? { ...connection, models: connection.models.filter(model => model.key !== modelKey) }
            : connection),
        })
        setConfirm(null)
        setIssues(null)
        setDirty(true)
        setNotice({ kind: 'warn', text: t('deletedPendingSave') })
      }

      const removeConnection = connectionKey => {
        setDraft(previous => previous === null ? previous : {
          ...previous,
          connections: previous.connections.filter(connection => connection.key !== connectionKey),
        })
        if (openKey === connectionKey) setOpenKey('')
        setConfirm(null)
        setIssues(null)
        setDirty(true)
        setNotice({ kind: 'warn', text: t('deletedPendingSave') })
      }

      /** Revert to the snapshot the draft was built from, without clearing an external-change warning. */
      const revert = () => {
        setConfirm(null)
        setNotice(null)
        if (server !== null) setDraft(draftFromValue(server))
        setDirty(false)
        setIssues(null)
      }

      const acceptSnapshot = value => applyComplete(value) || reload()

      const save = async () => {
        if (draft === null) return
        if (externalChange) {
          setNotice({ kind: 'error', text: t('conflict') })
          return
        }
        const found = validateDraft(draft.connections)
        if (Object.keys(found).length > 0) {
          setOpenKey(Object.keys(found)[0].split('.')[0])
          setIssues(found)
          setFocusTick(value => value + 1)
          setNotice({ kind: 'error', text: t('saveNeedsFix', { count: Object.keys(found).length }) + ' ' + issueSummary(found) })
          return
        }
        setIssues(null)
        setBusy('save')
        const controller = track()
        const result = await call('save', {
          revision: draft.revision,
          connections: payloadConnections(draft.connections),
        }, controller.signal)
        if (controller.signal.aborted) return
        setBusy('')
        if (!result.ok) {
          if (result.error.code === 'conflict') {
            autoOpenRef.current.clear()
            setExternalChange(true)
          }
          if (result.error.code !== 'aborted') setNotice({ kind: 'error', text: errorCopy(result.error, t) })
          return
        }
        if (await acceptSnapshot(result.value)) setNotice({ kind: 'success', text: t('saved') })
      }

      const clearUnconfirmedSignIn = id => {
        setUnconfirmedSignIns(previous => previous.has(id) ? new Set([...previous].filter(value => value !== id)) : previous)
      }

      const setRememberLogin = async (connectionId, enabled) => {
        if (draft === null || dirty || externalChange || busy !== '') return
        setBusy('remember-login')
        setNotice(null)
        const controller = track()
        try {
          const result = await call('remember-login', { id: connectionId, enabled, revision: draft.revision }, controller.signal)
          if (controller.signal.aborted) return
          if (!result.ok) {
            if (result.error.code === 'conflict') setExternalChange(true)
            if (result.error.code !== 'aborted') setNotice({ kind: 'error', text: errorCopy(result.error, t) })
            return
          }
          const saved = isSnapshot(result.value) ? result.value.connections.find(item => item?.id === connectionId) : undefined
          if (!saved || (saved.rememberLogin === true) !== enabled || !applyComplete(result.value, connectionId)) {
            setNotice({ kind: 'error', text: t('protocol') })
            return
          }
          setNotice({ kind: 'success', text: t(enabled ? 'rememberEnabled' : 'rememberDisabled') })
        } finally {
          if (!controller.signal.aborted) setBusy('')
        }
      }

      const startSignIn = async connectionId => {
        setBusy('sign-in')
        setWaiting(connectionId)
        clearUnconfirmedSignIn(connectionId)
        setNotice(null)
        const controller = track()
        const { result, attempt } = await requestSignIn(autoOpenRef.current, connectionId, call, controller.signal)
        if (controller.signal.aborted) return
        setBusy('')
        setWaiting('')
        if (!result.ok) {
          if (result.error.code === 'conflict') {
            autoOpenRef.current.clear()
            setExternalChange(true)
          }
          if (result.error.code !== 'aborted') setNotice({ kind: 'error', text: errorCopy(result.error, t) })
          return
        }
        if (isSnapshot(result.value)) applyAccounts(result.value, [attempt])
      }

      const endSignIn = async (connectionId, action) => {
        autoOpenRef.current.delete(connectionId)
        clearUnconfirmedSignIn(connectionId)
        setBusy(action)
        setWaiting('')
        setNotice(null)
        const controller = track()
        const result = await call(action, { id: connectionId }, controller.signal)
        if (controller.signal.aborted) return
        setBusy('')
        if (!result.ok) {
          if (result.error.code !== 'aborted') setNotice({ kind: 'error', text: errorCopy(result.error, t) })
          return
        }
        if (isSnapshot(result.value)) applyAccounts(result.value)
        if (action === 'sign-out') setNotice({ kind: 'success', text: t('signedOut') })
      }

      const manuallyOpenSignIn = (connectionId, url) => {
        autoOpenRef.current.delete(connectionId)
        if (openAuthorization(url) === 'opened') clearUnconfirmedSignIn(connectionId)
      }

      /**
       * Switch protocols without touching any other value: `max` left over from
       * Responses, or `stop` left checked, becomes a visible problem the user has
       * to resolve. Nothing is pruned behind their back.
       */
      const changeApiStyle = (connection, model, apiStyle) => {
        editModel(connection.key, model.key, { apiStyle })
        clearIssue(pathModel(connection.key, model.key, 'efforts'))
        clearIssue(pathModel(connection.key, model.key, 'stopSupport'))
        clearIssue(pathModel(connection.key, model.key, 'defaultEffort'))
      }

      const toggleEffort = (connection, model, effort, checked) => {
        const efforts = checked
          ? EFFORT_VOCAB.filter(value => value === effort || model.efforts.indexOf(value) !== -1)
          : model.efforts.filter(value => value !== effort)
        const defaultEffort = efforts.indexOf(model.defaultEffort) === -1 ? '' : model.defaultEffort
        editModel(connection.key, model.key, { efforts, defaultEffort })
        clearIssue(pathModel(connection.key, model.key, 'efforts'))
        clearIssue(pathModel(connection.key, model.key, 'defaultEffort'))
      }

      const importPreview = toolsOpen && importText.trim() !== '' ? parsePortableDocument(importText) : null
      const importConflicts = (() => {
        if (importPreview === null || importPreview.ok !== true) return []
        const existing = connections.map(connection => connection.id.trim()).filter(id => id !== '')
        return importPreview.ids.filter(id => existing.indexOf(id) !== -1)
      })()
      const importBlocked = importPreview === null || importPreview.ok !== true
        || importPreview.duplicates.length > 0 || importConflicts.length > 0 || dirty || externalChange

      const runImport = async () => {
        if (draft === null) return
        if (externalChange) {
          setNotice({ kind: 'error', text: t('conflict') })
          return
        }
        if (dirty) {
          setNotice({ kind: 'error', text: t('importNeedsSave') })
          return
        }
        const parsed = parsePortableDocument(importText)
        if (parsed.ok !== true) return
        const existing = draft.connections.map(connection => connection.id.trim()).filter(id => id !== '')
        const conflicts = parsed.ids.filter(id => existing.indexOf(id) !== -1)
        if (conflicts.length > 0 || parsed.duplicates.length > 0) return
        setBusy('import')
        const controller = track()
        const result = await call('import', { revision: draft.revision, document: importText.trim() }, controller.signal)
        if (controller.signal.aborted) return
        setBusy('')
        if (!result.ok) {
          if (result.error.code === 'conflict') setExternalChange(true)
          if (result.error.code !== 'aborted') setNotice({ kind: 'error', text: errorCopy(result.error, t) })
          return
        }
        if (await acceptSnapshot(result.value)) {
          setImportText('')
          setNotice({ kind: 'success', text: t('importDone', { count: parsed.count }) })
        }
      }

      const runExport = async () => {
        if (dirty) {
          setNotice({ kind: 'error', text: t('importNeedsSave') })
          return
        }
        setBusy('export')
        const controller = track()
        const result = await call('export', {}, controller.signal)
        if (controller.signal.aborted) return
        setBusy('')
        if (!result.ok) {
          if (result.error.code !== 'aborted') setNotice({ kind: 'error', text: errorCopy(result.error, t) })
          return
        }
        const text = exportTextOf(result.value)
        if (text === undefined) {
          setNotice({ kind: 'error', text: t('protocol') })
          return
        }
        setExportText(text)
        setToolsOpen(true)
        setNotice(null)
      }

      const copyExport = async () => {
        try {
          const clipboard = globalThis.navigator && globalThis.navigator.clipboard
          if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('clipboard unavailable')
          await clipboard.writeText(exportText)
          setNotice({ kind: 'success', text: t('copied') })
        } catch {
          setNotice({ kind: 'warn', text: t('copyHint') })
        }
      }

      const issueFor = path => issues === null ? undefined : issues[path]
      /** Translate one validation key into copy for the field that owns it. */
      const issueText = path => {
        const key = issueFor(path)
        return key === undefined ? undefined : t(key)
      }
      /**
       * Name every outstanding problem, not just how many there are.
       *
       * A rendered field shows its own message beside it; a field the current mode
       * hides has no such place, so the summary carries its label and message
       * rather than leaving a bare count unexplained.
       */
      const issueSummary = found => Object.keys(found).map(path => {
        const field = path.slice(path.lastIndexOf('.') + 1)
        const key = FIELD_LABELS[field]
        return (key === undefined || key === '' ? field : t(key)) + ' — ' + t(found[path])
      }).join('；')
      const fieldId = (connection, modelKey, field) => uid + '-' + connection.key + '-' + (modelKey || 'c') + '-' + field
      const noticeClass = kind => kind === 'error' ? 'age-notice age-err'
        : kind === 'warn' ? 'age-notice age-warn'
          : kind === 'success' ? 'age-notice age-ok' : 'age-notice'

      function statusChip(account, connection) {
        const configured = connection.clientId.trim() !== ''
        let key = 'statusNotSignedIn'
        let modifier = 'age-chip-idle'
        if (account !== null && account.pending === true) {
          key = 'statusPending'
          modifier = 'age-chip-warn'
        } else if (account !== null && account.signedIn === true) {
          key = 'statusSignedIn'
          modifier = 'age-chip-ok'
        } else if (!configured && (account === null || account.configured !== true)) {
          key = 'statusNotConfigured'
        }
        return h('span', { className: 'age-chip ' + modifier }, t(key))
      }

      function renderAccount(connection, account) {
        const connectionId = connection.id.trim()
        const configured = connection.clientId.trim() !== ''
        const pending = account !== null && account.pending === true
        const signedIn = account !== null && account.signedIn === true
        const authorizationUrl = account !== null ? account.authorizationUrl : undefined
        const username = account !== null ? textOf(account.username) : ''
        const accountError = account !== null && !!account.error
        const accountTenant = account !== null ? textOf(account.tenantId) : ''
        const buttons = []
        let signInWarning = null
        if (externalChange) {
          // Do not present a sign-in URL for a stale configuration.
        } else if (!connection.persisted || (account?.configured !== true && !pending && !signedIn)) {
          buttons.push(h('span', { className: 'age-hint', key: 'saved' }, t('connectionUnavailable')))
        } else if (!configured) {
          buttons.push(h('span', { className: 'age-hint', key: 'configured' }, t('clientIdHint')))
        } else if (pending) {
          if (typeof authorizationUrl === 'string' && authorizationUrl !== '') {
            const copy = signInPageCopy(waiting === connectionId, unconfirmedSignIns.has(connectionId), t)
            signInWarning = copy.warning
            buttons.push(h('button', {
              type: 'button', key: 'open', className: 'age-btn age-btn-primary',
              onClick: () => manuallyOpenSignIn(connectionId, authorizationUrl),
            }, copy.button))
          }
          buttons.push(h('button', {
            type: 'button', key: 'cancel', className: 'age-btn', disabled: busy !== '',
            onClick: () => { void endSignIn(connectionId, 'cancel') },
          }, t('cancelSignIn')))
        } else if (signedIn || account?.rememberLoginStatus === 'stored') {
          buttons.push(h('button', {
            type: 'button', key: 'out', className: 'age-btn', disabled: busy !== '',
            onClick: () => { void endSignIn(connectionId, 'sign-out') },
          }, t('signOut')))
        } else {
          buttons.push(h('button', {
            type: 'button', key: 'in', className: 'age-btn age-btn-primary', disabled: busy !== '',
            onClick: () => { void startSignIn(connectionId) },
          }, t('signIn')))
        }
        const mismatch = accountTenant !== '' && connection.tenantId.trim() !== ''
          && accountTenant.toLowerCase() !== connection.tenantId.trim().toLowerCase()
        return h('div', { className: 'age-account' },
          h('span', { className: 'age-label' }, t('account')),
          statusChip(account, connection),
          username === '' ? null : h('span', { className: 'age-id' }, t('signedInAs', { user: username })),
          h('div', { className: 'age-actions' }, buttons),
          signInWarning === null ? null : h('p', { className: 'age-warn', role: 'alert' }, signInWarning),
          accountError ? h('p', { className: 'age-err', role: 'alert' }, t('accountError')) : null,
          mismatch ? h('p', { className: 'age-err', role: 'alert' }, t('tenantMismatch')) : null,
          pending && authorizationUrl === undefined
            ? h('p', { className: 'age-hint', role: 'status' }, t('signingIn'))
            : null,
        )
      }

      function renderRememberLogin(connection, account) {
        if (!connection.persisted) return null
        const view = rememberLoginView(connection, account)
        return checkField({
          id: fieldId(connection, null, 'remember-login'), label: t('rememberLogin'), checked: view.checked,
          disabled: !view.canToggle || dirty || externalChange || busy !== '' || account?.pending === true,
          hint: t(view.copy) + (dirty ? ' ' + t('rememberDraft') : ''),
          onChange: enabled => { void setRememberLogin(connection.id, enabled) },
        })
      }

      function renderModel(connection, model, index) {
        const at = field => pathModel(connection.key, model.key, field)
        const deleting = confirm !== null && confirm.kind === 'model'
          && confirm.key === connection.key && confirm.modelKey === model.key
        const modelLabel = model.name.trim() !== '' ? model.name.trim() : (model.id.trim() !== '' ? model.id.trim() : t('untitled'))
        const effortsAllowed = effortLabels(model.apiStyle)
        const protocolLabel = t(model.apiStyle === 'responses' ? 'apiStyleResponses' : 'apiStyleChat')
        const defaultOptions = [{ value: '', label: t('defaultEffortUnset') }]
          .concat(model.efforts.map(effort => ({ value: effort, label: effort })))
        return h('div', { className: 'age-model', key: model.key },
          h('div', { className: 'age-modelhead' },
            h('span', { className: 'age-modelname' }, t('model') + ' ' + (index + 1) + ' · ' + modelLabel),
            h('span', { className: 'age-spacer' }),
            deleting
              ? h('span', { className: 'age-confirm', role: 'group', 'aria-label': t('deleteModel') },
                h('span', { className: 'age-err' }, t('deleteModelConfirm', { name: modelLabel })),
                h('button', { type: 'button', className: 'age-btn age-btn-danger', onClick: () => removeModel(connection.key, model.key) }, t('confirmDelete')),
                h('button', { type: 'button', className: 'age-btn', onClick: () => setConfirm(null) }, t('cancel')))
              : h('button', {
                type: 'button', className: 'age-btn age-btn-danger', disabled: busy !== '',
                onClick: () => setConfirm({ kind: 'model', key: connection.key, modelKey: model.key }),
              }, t('deleteModel')),
          ),
          h('div', { className: 'age-grid' },
            textField({
              id: fieldId(connection, model.key, 'id'), label: t('modelId'), value: model.id,
              onChange: bindModel(connection.key, model.key, 'id'), issue: issueText(at('id')),
              hint: t('modelIdHint'), maxLength: 512, readOnly: model.persisted === true,
            }),
            textField({
              id: fieldId(connection, model.key, 'name'), label: t('modelName'), value: model.name,
              onChange: bindModel(connection.key, model.key, 'name'), issue: issueText(at('name')), maxLength: 512,
            }),
            textField({
              id: fieldId(connection, model.key, 'alias'), label: t('modelAlias'), value: model.alias,
              onChange: bindModel(connection.key, model.key, 'alias'), issue: issueText(at('alias')),
              hint: t('modelAliasHint'), maxLength: 512,
            }),
            selectField({
              id: fieldId(connection, model.key, 'apiStyle'), label: t('apiStyle'), value: model.apiStyle,
              options: [
                { value: 'chat-completions', label: t('apiStyleChat') },
                { value: 'responses', label: t('apiStyleResponses') },
              ],
              onChange: value => { changeApiStyle(connection, model, value) },
              hint: t('apiStyleKeep'),
            }),
            selectField({
              id: fieldId(connection, model.key, 'toolSupport'), label: t('toolSupport'), value: model.toolSupport,
              options: [
                { value: '', label: t('toolUnset') },
                { value: 'supported', label: t('toolSupported') },
                { value: 'unsupported', label: t('toolUnsupported') },
              ],
              onChange: bindModel(connection.key, model.key, 'toolSupport'),
              hint: t('toolHint'),
            }),
            textField({
              id: fieldId(connection, model.key, 'contextWindow'), label: t('contextWindow'),
              value: model.contextWindow, onChange: bindModel(connection.key, model.key, 'contextWindow'),
              issue: issueText(at('contextWindow')), hint: t('windowHint'), inputMode: 'numeric', maxLength: 18,
            }),
            textField({
              id: fieldId(connection, model.key, 'maxOutputTokens'), label: t('maxOutputTokens'),
              value: model.maxOutputTokens, onChange: bindModel(connection.key, model.key, 'maxOutputTokens'),
              issue: issueText(at('maxOutputTokens')), hint: t('windowHint'), inputMode: 'numeric', maxLength: 18,
            }),
            selectField({
              id: fieldId(connection, model.key, 'defaultEffort'), label: t('defaultEffort'), value: model.defaultEffort,
              options: defaultOptions, onChange: bindModel(connection.key, model.key, 'defaultEffort'),
              issue: issueText(at('defaultEffort')),
            }),
          ),
          h('div', { className: 'age-field' },
            h('span', { className: 'age-label', id: fieldId(connection, model.key, 'efforts-label') }, t('reasoningEfforts')),
            h('div', {
              className: 'age-efforts', role: 'group',
              'aria-labelledby': fieldId(connection, model.key, 'efforts-label'),
            }, visibleEfforts(model).map(effort => {
              const supported = effortsAllowed.indexOf(effort) !== -1
              const checkedEffort = model.efforts.indexOf(effort) !== -1
              return h('label', { className: supported ? 'age-check' : 'age-check age-check-invalid', key: effort },
                h('input', {
                  type: 'checkbox',
                  checked: checkedEffort,
                  'aria-invalid': supported ? undefined : 'true',
                  onChange: event => toggleEffort(connection, model, effort, event.target.checked),
                }),
                h('span', null, supported ? effort : t('effortNotForProtocol', { effort, protocol: protocolLabel })))
            })),
            h('span', { className: 'age-hint' }, t('effortsHint')),
            issueText(at('efforts')) === undefined ? null : h('span', { className: 'age-err' }, issueText(at('efforts'))),
          ),
          h('div', { className: 'age-efforts' },
            checkField({
              id: fieldId(connection, model.key, 'temperatureSupport'), label: t('temperatureSupport'),
              checked: model.temperatureSupport,
              onChange: bindModel(connection.key, model.key, 'temperatureSupport'),
            }),
            checkField({
              id: fieldId(connection, model.key, 'stopSupport'), label: t('stopSupport'),
              checked: model.stopSupport,
              onChange: bindModel(connection.key, model.key, 'stopSupport'),
              issue: model.apiStyle === 'responses' && model.stopSupport ? t('vStopResponses') : undefined,
              // Only a Responses model needs the explanation; on Chat Completions the
              // protocol does accept stop, so the same sentence would be false.
              hint: model.apiStyle === 'responses' ? t('stopUnavailable') : undefined,
            }),
          ),
        )
      }

      function renderConnection(connection) {
        const nativeAuth = server?.nativeAuth === true
        const account = accountOf(accounts, connection)
        const open = openKey === connection.key
        const bodyId = uid + '-body-' + connection.key
        const headId = uid + '-head-' + connection.key
        const name = connection.name.trim() !== '' ? connection.name.trim() : (connection.id.trim() !== '' ? connection.id.trim() : t('untitled'))
        const idText = connection.id.trim() !== '' ? connection.id.trim() : t('noId')
        const deleting = confirm !== null && confirm.kind === 'connection' && confirm.key === connection.key
        const at = field => pathConnection(connection.key, field)
        return h('div', { className: 'age-card', key: connection.key },
          h('div', { className: 'age-cardhead' },
            h('button', {
              type: 'button', className: 'age-btn age-btn-ghost', id: headId,
              'aria-expanded': open ? 'true' : 'false', 'aria-controls': bodyId,
              'aria-label': name,
              onClick: () => { setOpenKey(open ? '' : connection.key); setConfirm(null) },
            }, open ? '▾' : '▸'),
            h('span', { className: 'age-cardname' },
              h('span', { className: 'age-name' }, name),
              h('span', { className: 'age-id' }, idText)),
            statusChip(account, connection),
            nativeAuth && connection.persisted ? null : h('span', { className: 'age-actions' },
              deleting
                ? h('span', { className: 'age-confirm', role: 'group', 'aria-label': t('deleteConnection') },
                  h('span', { className: 'age-err' }, t('deleteConnectionConfirm', { name })),
                  h('button', { type: 'button', className: 'age-btn age-btn-danger', onClick: () => removeConnection(connection.key) }, t('confirmDelete')),
                  h('button', { type: 'button', className: 'age-btn', onClick: () => setConfirm(null) }, t('cancel')))
                : h('button', {
                  type: 'button', className: 'age-btn age-btn-danger', disabled: busy !== '',
                  onClick: () => { setOpenKey(connection.key); setConfirm({ kind: 'connection', key: connection.key }) },
                }, t('deleteConnection'))),
          ),
          open
            ? h('div', { className: 'age-cardbody', id: bodyId, role: 'group', 'aria-labelledby': headId,
                inert: saving ? true : undefined },
              renderAccount(connection, account),
              renderRememberLogin(connection, account),
              h('div', { className: 'age-grid' },
                textField({
                  id: fieldId(connection, null, 'id'), label: t('connectionId'), value: connection.id,
                  onChange: bindConnection(connection.key, 'id'), issue: issueText(at('id')),
                  hint: t('connectionIdHint'), maxLength: 64, readOnly: connection.persisted === true,
                }),
                textField({
                  id: fieldId(connection, null, 'name'), label: t('name'), value: connection.name,
                  onChange: bindConnection(connection.key, 'name'), issue: issueText(at('name')), maxLength: 200,
                }),
                textField({
                  id: fieldId(connection, null, 'tenantId'), label: t('tenantId'), value: connection.tenantId,
                  onChange: bindConnection(connection.key, 'tenantId'), issue: issueText(at('tenantId')),
                  placeholder: '00000000-0000-0000-0000-000000000000', maxLength: 36,
                  readOnly: nativeAuth && connection.persisted,
                }),
                textField({
                  id: fieldId(connection, null, 'clientId'), label: t('clientId'), value: connection.clientId,
                  onChange: bindConnection(connection.key, 'clientId'), issue: issueText(at('clientId')),
                  hint: t('clientIdHint'), placeholder: '00000000-0000-0000-0000-000000000000', maxLength: 36,
                  readOnly: nativeAuth && connection.persisted,
                }),
                textField({
                  id: fieldId(connection, null, 'expectedUsername'), label: t('expectedUsername'),
                  value: connection.expectedUsername,
                  onChange: bindConnection(connection.key, 'expectedUsername'), issue: issueText(at('expectedUsername')),
                  hint: t('expectedUsernameHint'), maxLength: 320,
                }),
                textField({
                  id: fieldId(connection, null, 'endpoint'), label: t('endpoint'), value: connection.endpoint,
                  onChange: bindConnection(connection.key, 'endpoint'), issue: issueText(at('endpoint')),
                  hint: t('endpointHint'), maxLength: 512,
                  placeholder: 'https://host.ai.gateway.azure.com/route/models/openai/v1',
                  readOnly: nativeAuth && connection.persisted,
                }),
                selectField({
                  id: fieldId(connection, null, 'redirectHost'), label: t('redirectHost'), value: connection.redirectHost,
                  options: [{ value: 'localhost', label: 'localhost' }, { value: '127.0.0.1', label: '127.0.0.1' }],
                  onChange: bindConnection(connection.key, 'redirectHost'), hint: t('redirectHint'),
                }),
                textField({
                  id: fieldId(connection, null, 'redirectPort'), label: t('redirectPort'), value: connection.redirectPort,
                  onChange: bindConnection(connection.key, 'redirectPort'), issue: issueText(at('redirectPort')),
                  hint: t('portHint'), inputMode: 'numeric', maxLength: 5,
                }),
                textField({
                  id: fieldId(connection, null, 'redirectPath'), label: t('redirectPath'), value: connection.redirectPath,
                  onChange: bindConnection(connection.key, 'redirectPath'), issue: issueText(at('redirectPath')),
                  hint: t('pathHint'), maxLength: 128,
                }),
                checkField({
                  id: fieldId(connection, null, 'enabled'), label: t('enabled'), checked: connection.enabled,
                  onChange: bindConnection(connection.key, 'enabled'),
                }),
              ),
              nativeAuth ? h('p', { className: 'age-hint' }, t('managedModels') + ' ' + t('gatewayPinned')) : h('div', { className: 'age-modelhead', style: { marginTop: '12px' } },
                h('span', { className: 'age-modelname' }, t('models') + ' (' + connection.models.length + ')'),
                h('span', { className: 'age-spacer' }),
                h('button', {
                  type: 'button', className: 'age-btn', disabled: busy !== '',
                  onClick: () => addModel(connection.key),
                }, t('addModel'))),
              !nativeAuth && connection.models.length === 0 ? h('p', { className: 'age-hint' }, t('emptyModels')) : null,
              nativeAuth ? null : connection.models.map((model, index) => renderModel(connection, model, index)),
            )
            : null,
        )
      }

      function renderTools() {
        const preview = importPreview
        const previewBad = preview !== null && (preview.ok !== true || preview.duplicates.length > 0 || importConflicts.length > 0)
        const previewText = (() => {
          if (preview === null) return null
          if (preview.ok !== true) {
            if (preview.reason === 'version') return t('importVersion', { version: PORTABLE_VERSION })
            if (preview.reason === 'tooLarge') return t('importTooLarge')
            return t('importInvalid')
          }
          if (preview.duplicates.length > 0) return t('importDuplicate', { ids: shortList(preview.duplicates) })
          if (importConflicts.length > 0) return t('importConflict', { ids: shortList(importConflicts) })
          return t('importPreview', { count: preview.count, ids: shortList(preview.ids) })
        })()
        return h('div', { className: 'age-card' },
          h('div', { className: 'age-cardbody' },
            h('h3', { className: 'age-name' }, t('importTitle')),
            h('p', { className: 'age-hint' }, t('importHint')),
            dirty ? h('p', { className: 'age-err' }, t('importNeedsSave')) : null,
            h('div', { className: 'age-field' },
              h('label', { className: 'age-label', htmlFor: uid + '-import' }, t('importTitle')),
              h('textarea', {
                id: uid + '-import',
                className: 'age-textarea',
                value: importText,
                spellCheck: false,
                onChange: event => { setImportText(event.target.value) },
                placeholder: '{"version":1,"connections":[]}',
              }),
              previewText === null ? null : h('span', {
                className: previewBad ? 'age-err' : 'age-hint',
                role: 'status',
              }, previewText)),
            h('div', { className: 'age-actions', style: { marginTop: '8px' } },
              h('button', {
                type: 'button', className: 'age-btn age-btn-primary',
                disabled: busy !== '' || importBlocked,
                onClick: () => { void runImport() },
              }, t('importAction'))),
            h('h3', { className: 'age-name', style: { marginTop: '16px' } }, t('exportTitle')),
            h('p', { className: 'age-hint' }, t('exportHint')),
            h('p', { className: 'age-hint' }, t('perDeviceNote')),
            h('div', { className: 'age-field' },
              h('label', { className: 'age-label', htmlFor: uid + '-export' }, t('exportTitle')),
              h('textarea', {
                id: uid + '-export',
                className: 'age-textarea',
                value: exportText,
                readOnly: true,
                spellCheck: false,
                placeholder: t('exportEmpty'),
              })),
            h('div', { className: 'age-actions', style: { marginTop: '8px' } },
              h('button', {
                type: 'button', className: 'age-btn', disabled: busy !== '' || dirty,
                onClick: () => { void runExport() },
              }, t('exportAction')),
              h('button', {
                type: 'button', className: 'age-btn', disabled: exportText === '',
                onClick: () => { void copyExport() },
              }, t('copy'))),
          ),
        )
      }

      function renderBody() {
        const issueCount = issues === null ? 0 : Object.keys(issues).length
        const anySignedIn = connections.some(connection => {
          const account = accountOf(accounts, connection)
          return account !== null && account.signedIn === true
        })
        return h(React.Fragment, null,
          h('div', { className: 'age-toolbar' },
            h('button', {
              type: 'button', className: 'age-btn age-btn-primary',
              disabled: busy !== '' || !dirty || externalChange,
              onClick: () => { void save() },
            }, t('save')),
            h('button', {
              type: 'button', className: 'age-btn', disabled: busy !== '',
              onClick: () => { if (dirty) setConfirm({ kind: 'reload' }); else void reload() },
            }, t('reload')),
            h('button', {
              type: 'button', className: 'age-btn', disabled: busy !== '' || !dirty,
              onClick: revert,
            }, t('revert')),
            h('button', {
              type: 'button', className: 'age-btn', disabled: busy !== '',
              onClick: addConnection,
            }, t('addConnection')),
            h('button', {
              type: 'button', className: 'age-btn',
              'aria-expanded': toolsOpen ? 'true' : 'false',
              onClick: () => setToolsOpen(!toolsOpen),
            }, t('importExport')),
            h('span', { className: 'age-spacer' }),
            dirty ? h('span', { className: 'age-count', role: 'status' }, t('dirty')) : null),
          confirm !== null && confirm.kind === 'reload'
            ? h('div', { className: 'age-notice', role: 'group', 'aria-label': t('discardTitle') },
              h('p', { className: 'age-warn' }, t('discardDraft')),
              h('div', { className: 'age-actions' },
              h('button', {
                type: 'button', className: 'age-btn age-btn-primary',
                disabled: busy !== '',
                onClick: () => { setConfirm(null); void reload() },
                }, t('discardConfirm')),
                h('button', { type: 'button', className: 'age-btn', onClick: () => setConfirm(null) }, t('cancel'))))
            : null,
          externalChange ? h('p', { className: 'age-notice age-warn', role: 'alert' }, t('conflict')) : null,
          issueCount > 0
            ? h('p', { className: 'age-err', role: 'alert' },
              t('saveNeedsFix', { count: issueCount }) + ' ' + issueSummary(issues))
            : null,
          notice === null ? null : h('p', { className: noticeClass(notice.kind), role: notice.kind === 'error' ? 'alert' : 'status' }, notice.text),
          anySignedIn ? h('p', { className: 'age-notice age-warn' }, t('reloginNote')) : null,
          toolsOpen ? renderTools() : null,
          connections.length === 0
            ? h('div', { className: 'age-notice' },
              h('p', { className: 'age-warn' }, t('noConnections')),
              h('p', { className: 'age-hint' }, t('noConnectionsHint')))
            : null,
          connections.map(connection => renderConnection(connection)),
        )
      }

      if (props.onlyLegacy && server?.nativeAuth === true) return null
      const header = [
        h('style', { key: 'age-style' }, CSS),
        h('h2', { className: 'age-title', key: 'age-title' }, t('title')),
        h('p', { className: 'age-intro', key: 'age-intro' }, t('intro')),
        h('p', { className: 'age-hint', key: 'age-capability' }, t('capabilityHint')),
        h('p', { className: 'age-hint', key: 'age-security' }, t('securityHint')),
      ]

      if (!allowed) {
        return h('section', { className: 'age-panel', ref: rootRef },
          header,
          h('p', { className: 'age-notice age-warn', role: 'status' }, t('desktopOnly')))
      }

      return h('section', {
        className: 'age-panel',
        ref: rootRef,
        'aria-busy': phase === 'loading' || busy !== '' ? 'true' : undefined,
      },
      header,
      phase === 'loading' ? h('p', { className: 'age-muted', role: 'status' }, t('loading')) : null,
      phase === 'error'
        ? h('div', { className: 'age-errorbox' },
          h('p', { className: 'age-err', role: 'alert' }, failure === null ? t('loadFailed') : errorCopy(failure, t)),
          h('div', { className: 'age-actions' },
            h('button', { type: 'button', className: 'age-btn', disabled: busy !== '', onClick: () => { void reload() } }, t('retry'))))
        : null,
      phase === 'ready' ? renderBody() : null)
    }

    // ---------------------------------------------------------------------
    // Client plugin body.
    // ---------------------------------------------------------------------

    function safeGet(ctx, name) {
      try {
        return typeof ctx.get === 'function' ? ctx.get(name) : undefined
      } catch {
        return undefined
      }
    }

    /**
     * Register this panel's dictionary and return its translator. The contract
     * used here is the shipped one — `register(ns, { <locale>: {key: text} })`
     * returning a disposer, and `bind(ns)` returning a stable translator — so a
     * panel whose locale service is missing or refuses a duplicate registration
     * falls back to the dictionary compiled into this file.
     */
    function bindTranslator(ctx, locale) {
      if (locale && typeof locale.register === 'function' && typeof locale.bind === 'function') {
        try {
          const dispose = locale.register(NS, STRINGS)
          if (typeof ctx.effect === 'function' && typeof dispose === 'function') {
            ctx.effect(() => dispose, 'azure-gateway-entra: labels')
          }
          return locale.bind(NS)
        } catch {
          // A duplicate registration during a hot reload falls back to the local dictionary.
        }
      }
      return localTranslate
    }

    function apply(ctx) {
      const connection = safeGet(ctx, 'connection')
      const locale = safeGet(ctx, 'locale')
      const t = bindTranslator(ctx, locale)
      const allowed = isDesktopSurface()
      const call = makeCall(connection, allowed)
      ctx.slots.inject(SLOT, () => ctx.slots.register({
        name: SLOT,
        id: SLOT_ID,
        order: SLOT_ORDER,
        label: () => t('title'),
      }, props => h(Panel, { ...(isRecord(props) ? props : {}), call, t, locale, allowed, onlyLegacy: true })))
      ctx.slots.inject(PLUGIN_CONFIG_SLOT, () => ctx.slots.register({
        name: PLUGIN_CONFIG_SLOT, key: '@local/dsh-azure-gateway-entra',
      }, props => h(Panel, { ...(isRecord(props) ? props : {}), call, t, locale, allowed })))
    }

    return {
      // Exactly the services this panel needs: the slot registry to place it and
      // the authenticated Connection carrier to reach the Host half. The locale
      // service is optional, so a missing one degrades to the built-in dictionary
      // instead of keeping the panel off the page.
      inject: ['slots', 'connection'],
      apply,
      // Pure helpers kept reachable for the offline unit test; nothing in the
      // runtime path reads this field.
      __test: {
        NS,
        CHANNEL,
        ENDPOINT,
        SLOT,
        SLOT_ID,
        SLOT_ORDER,
        PORTABLE_VERSION,
        PORTABLE_MAX_BYTES,
        EFFORT_VOCAB,
        EFFORTS,
        STRINGS,
        CSS,
        DESKTOP_SCHEME,
        Panel,
        apply,
        bindTranslator,
        isDesktopSurface,
        makeCall,
        errorCopy,
        localTranslate,
        draftFromValue,
        accountUpdate,
        rememberLoginView,
        openAuthorization,
        requestSignIn,
        autoOpenSignIn,
        signInPageCopy,
        payloadConnections,
        validateDraft,
        parsePortableDocument,
        exportTextOf,
        toConnectionDraft,
        toModelDraft,
        blankConnection,
        blankModel,
        effortLabels,
        visibleEfforts,
        endpointProblem,
      },
    }
  },
})
