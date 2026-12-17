# Windows 内网试用指南

准备 Windows x64、Node.js **24.15.0**、Git 和已获准使用的 OpenCode 与模型。以下步骤用 Windows 上的 OpenCode **2.1.4** 验证。CodeAtlas 源码 ZIP 可直接编译，待分析仓库须保有 Git 元数据和可读的固定提交。先拿可公开的仓库做首建验证，记录实际关卡成绩，再决定是否使用内部源码。

## 下载并编译指定提交

从[开发分支](https://github.com/tim-zxy/CodeAtlas/tree/dev/v2)找到验收回执中的完整 40 位提交 SHA，打开该提交页面，使用下列地址下载同一版本。若审批渠道还给出了同一 ZIP 的 SHA-256，务必核对二者一致。源码提交 SHA 标识 Git 源码树，ZIP 的 SHA-256 校验文件本身。

```powershell
$commit = '<验收回执中的完整 40 位 SHA>'
$zip = Join-Path $PWD "CodeAtlas-$commit.zip"
Invoke-WebRequest "https://github.com/tim-zxy/CodeAtlas/archive/$commit.zip" -OutFile $zip
Get-FileHash -Algorithm SHA256 -LiteralPath $zip
Expand-Archive -LiteralPath $zip -DestinationPath .
Set-Location -LiteralPath (Join-Path $PWD "CodeAtlas-$commit")
$source = $PWD.Path
$cli = Join-Path $source 'dist/cli.js'
node --version
git --version
npm ci
npm run build
```

使用仓库的 `package-lock.json`。内网构建时先由管理员提供镜像或完整 npm 缓存，确保锁文件中的分发资源可取。缓存齐全可运行 `npm ci --offline --no-audit --no-fund`。预热或转移缓存时保留锁文件及其完整性校验。在上述步骤中，`node --version` 应为 `v24.15.0`。

## 配置独立 Profile 和项目级 OpenCode

在目标 Git 仓库根目录配置 OpenCode。选择全新且只对获准用户开放的 Profile 目录。指定的程序路径包含空格和中文时，用 PowerShell 变量和 `-LiteralPath` 传递。

```powershell
$env:CODEATLAS_HOME = 'D:\CodeAtlas-Profile'
node $cli doctor
Set-Location -LiteralPath 'D:\目标 Git 仓库'
git rev-parse --show-toplevel
git rev-parse HEAD
node $cli scope discover .
node $cli install --agent opencode --scope project --access host
node $cli integration status --agent opencode --scope project --access host
opencode --version
opencode mcp list
opencode models
```

`doctor` 显示 Node、Git、SQLite、WAL、Schema 和当前 Profile。安装写入项目级 `opencode.json`（已有配置时也可能是 `opencode.jsonc`）和本地 Skill 文件。确认 MCP `codeatlas` 已连接，且 `.opencode/skills` 下的 `codeatlas-generate`、`codeatlas-knowledge` 和 `codeatlas-maintain` 各含一份 `SKILL.md`。OpenCode 2.1.4 可用下列命令查看宿主发现的目录和 Skill。首次模型调用前还要确认 OpenCode 会话的工作目录就是目标 Git 仓，以及当前选定的模型符合内网出口要求。 [OpenCode MCP 配置](https://opencode.ai/docs/mcp-servers) · [OpenCode Skills](https://opencode.ai/docs/skills)

```powershell
$location = [uri]::EscapeDataString($PWD.Path)
opencode api --header "x-opencode-directory:$location" GET /api/location
opencode api --header "x-opencode-directory:$location" GET /api/mcp
opencode api --header "x-opencode-directory:$location" GET /api/skill
```

冷启动时 MCP 列表可能暂时为空或显示 `pending`，待服务初始化后再读取，确认状态为 `connected`。包含中文的目录通过百分号编码作为 API 请求头，配置文件中的实际路径仍使用原始目录。

项目级执行连接由 Node 通过 stdio 启动 `dist/cli.js mcp serve`，并保存准确的仓库和 Profile 路径。只有需要领取或提交的授权连接才应用 `--access host` 和对应的 `CODEATLAS_HOST_EXECUTION=1`。只读使用可在单独的项目接入上设 `--access read`。本机路径、Profile、项目接入配置和模型凭据按内部要求存放。源码只交给获准的内网宿主及模型出口。引用以本地固定 Git 位置回查。

### 建立独立核验连接

同一项目的两个会话可以共用同一个 MCP 客户端。使用作者的客户端领取自己的 Verification 会被产品拦下，即使换了聊天窗口。用两个独立会话做实际写作与核验，并让核验会话使用独立的项目级 MCP 连接。两条连接共享同一个待分析仓库、CodeAtlas 制品和 Profile。已有执行器先结束当前任务，确认没有在途租约后再修改配置。 [OpenCode MCP 服务与连接配置](https://opencode.ai/docs/mcp-servers/)

如果项目只有安装生成的 `opencode.json`，在目标仓库根目录用 PowerShell 7 执行以下命令。它只复制项目中既有的本地 `codeatlas` 启动项，保留原程序、Profile 和宿主执行设置。若安装更新的是 `opencode.jsonc`，或项目另有 `.opencode/opencode.json(c)` 等覆盖项，请用编辑器在实际生效文件的 `mcp.servers` 内把同一个 `codeatlas` 对象复制为 `codeatlas_verify`，保留注释和其他配置。先检查目标别名没有被占用。

```powershell
$path = Join-Path $PWD.Path 'opencode.json'
$config = Get-Content -Raw -Encoding utf8 -LiteralPath $path | ConvertFrom-Json -AsHashtable
$servers = $config.mcp.servers
$base = $servers.codeatlas
if ($base.type -ne 'local' -or $base.environment.CODEATLAS_HOST_EXECUTION -ne '1') {
  throw '请先完成本项目的 CodeAtlas host 安装'
}
if ($servers.Contains('codeatlas_verify')) {
  throw '核验别名已存在，请检查现有配置后继续'
}
$servers['codeatlas_verify'] = $base | ConvertTo-Json -Depth 30 | ConvertFrom-Json -AsHashtable
$config | ConvertTo-Json -Depth 30 | Set-Content -Encoding utf8NoBOM -LiteralPath $path
$location = [uri]::EscapeDataString($PWD.Path)
opencode api --header "x-opencode-directory:$location" GET /api/mcp
```

检查 `codeatlas` 和 `codeatlas_verify` 均为 `connected`。连接未刷新时，在原仓库目录重新进入 OpenCode 后再检查。作者用顶层 `codeatlas_*` 工具领取和提交 Draft。核验者在一个独立会话中选用获准模型，使用独立别名发现的顶层工具领取对应的 Verification。本机 OpenCode 2.1.4 暴露的名称是 `codeatlas_verify_claim_generation_tasks`、`codeatlas_verify_explore_task_source` 和 `codeatlas_verify_submit_generation_result`，以实际发现的名称为准。核验者只用自己的租约读取同一 Run 的冻结稿、完整章节及固定来源。两边提交时均把 `claimNext` 设为 `false`，避免跨角色自动连领。

> 你负责独立核验。请通过本项目的 `codeatlas_verify` MCP 连接领取 Run <Run ID> 中 <逻辑键> 的 Verification。用收到的任务、租约和 epoch 读取完整冻结稿与固定源码，按实际语义核验契约作判断。仅完成当前核验并在提交后停止。

需要撤销时，先结束或按既有流程正常停止核验会话及其租约，然后从实际项目配置的 `mcp.servers` 删除 `codeatlas_verify` 一项。上述纯 JSON 文件可在项目根目录这样处理。重查项目，确认作者连接还在，核验连接已消失。配置只保存在本地项目，模型凭据继续由现有 OpenCode 配置管理。

```powershell
$path = Join-Path $PWD.Path 'opencode.json'
$config = Get-Content -Raw -Encoding utf8 -LiteralPath $path | ConvertFrom-Json -AsHashtable
if ($config.mcp.servers.Contains('codeatlas_verify')) {
  $null = $config.mcp.servers.Remove('codeatlas_verify')
  $config | ConvertTo-Json -Depth 30 | Set-Content -Encoding utf8NoBOM -LiteralPath $path
}
$location = [uri]::EscapeDataString($PWD.Path)
opencode api --header "x-opencode-directory:$location" GET /api/mcp
```

## 首次生成和独立核验

先从目标仓库根目录创建带语义 G3 的 Run。下面的设置在创建新 Run 时生效，OpenCode 无需继承这个终端变量。为同一次操作保留原请求 ID。获授权的 OpenCode 会话负责 Overview、写作和核验。已有 Run 沿用它创建时的核验契约。

```powershell
$oldReviewMode = $env:CODEATLAS_MARKDOWN_G3_SEMANTIC
try {
  $env:CODEATLAS_MARKDOWN_G3_SEMANTIC = '1'
  node $cli plan . --lang zh-CN --request-id intranet-first-plan --workflow markdown-v1
} finally {
  $env:CODEATLAS_MARKDOWN_G3_SEMANTIC = $oldReviewMode
}
node $cli run progress '<Run ID>'
node $cli run plan '<Run ID>'
```

在当前项目新开 OpenCode 会话，选择获准的日常模型，并发送以下提示词，把 `<Run ID>` 替换为上一步的回执。保留日常宿主配置和认证。用项目级配置把这个项目绑定到新装的 CLI 和独立 Profile。

> 使用项目中的 codeatlas-generate 和 CodeAtlas MCP，领取已有 Run <Run ID>。按该 Run 固定的 Git 版本完成 Overview 和中文 Standard Wiki、Cards 的规划。在独立 G1 前停下，返回 Run ID、Snapshot ID、计划版本和指纹。只负责规划作者任务，按当前租约实读源码。遇到未读证据，按返回的缺口补读并确认来源支持原断言。遇到无法继续的错误，保留原 Run 并报告当前关卡。

模型如收到同时列出多个证据缺口的 `diagnostic.problems`，由原作者用同一租约补读，检查实际返回的行和证据适用性后再修正。核验者首次领取 Verification 时，按任务返回的 `input.markdownReviewSchema` 和 `resultShape` 核对实际启用的契约。

计划锁定后，独立会话基于同一固定源码执行 G1。核验通过时，在原 Run 上按照 `codeatlas-generate` 所列契约，使用已核验 Run ID、Snapshot ID、版本及指纹构造 `expectedPlan`，通过 OpenCode 的 `control_run` 恢复。作者和验证者分别领取各自任务。发布完成后查看实际出版与可信读取结果。

## 查看进度、停止与恢复

```powershell
node $cli run progress '<Run ID>'
node $cli run events '<Run ID>'
node $cli run pause '<Run ID>'
```

要停止时，在 OpenCode 中先中断正在运行的对应会话，确认执行已结束，然后查看原 Run 和 Task。仍显示未知在途时，保留现场并按当前 Skill 和工具提示确认原执行器已停止，再由授权连接恢复。已有锁定计划进入 Draft 时沿用独立 G1 审核过的绑定。切换代码版本时使用相应版本构建目录和独立 Profile，保留原 Profile 及其回执。

## 导出和阅读

拿到计划回执中的 Scope ID 后，在已有可信出版时运行正式离线导出。每次使用新目标目录。

```powershell
node $cli export '<Scope ID>' --lang zh-CN --offline --target 'D:\CodeAtlas-导出'
Get-Item -LiteralPath 'D:\CodeAtlas-导出\index.md'
```

原始导出的 Markdown 入口是 `index.md`。目录中 `manifest.json` 保留审计清单和固定 Git 引用。用获授权的仓库本地会话按清单指定的版本、路径和行范围核对。可信集合为空时先查看生产、核验和隔离状态。

从正式离线导出生成可移植阅读副本，使用一个新目录。打开副本中的 `index.html`，或使用普通 Markdown 阅读器打开 `index.md`。

```powershell
$reader = Join-Path $source 'scripts/reading.mjs'
node $reader --input 'D:\CodeAtlas-导出' --target 'D:\CodeAtlas-阅读'
Get-Item -LiteralPath 'D:\CodeAtlas-阅读\index.html'
```

需要把 Mermaid 图保存在离线阅读包内时，显式提供本机 Chromium 或 Edge 可执行文件及经批准、已核对版本和哈希的本地 Mermaid 构建文件。两个参数一起提供。使用另一个新目录。

```powershell
node $reader --input 'D:\CodeAtlas-导出' --target 'D:\CodeAtlas-图文阅读' `
  --browser 'D:\Tools\Chrome\chrome.exe' --mermaid 'D:\Tools\Mermaid\mermaid.min.js'
```

缺少本地渲染依赖或图生成失败时，可查看正文中保留的 Mermaid 定义。外链和正式导出中未打包的图像资源在副本中提示不可用。用副本的来源入口核对固定位置，实际源码仍受原访问权限约束。

## 记录试用结果

请报告提交 SHA、OpenCode 与 Node 版本、脱敏 Run 状态、Overview 首次受理结果、G1/G2/G3 状态、是否读到了本次新生成的可信文档，以及第一个阻塞。回传脱敏文字即可。源码、凭据、知识库、原始模型轨迹及内部项目配置留在获准环境。
