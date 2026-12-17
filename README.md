# CodeAtlas V2

CodeAtlas 从固定 Git 版本生成带源码引用的 Wiki 和 Cards。CLI、MCP 和 TypeScript SDK 共用本地 SQLite 数据。此分支是开发快照。

从 GitHub 下载指定提交并在 Windows 内网使用 OpenCode 时，参阅[内网试用指南](docs/zh-CN-intranet.md)。

## 构建与测试

环境为 Windows x64、Node.js **24.15.0**、Git。下面的命令在仓库根目录运行，使用锁文件安装依赖并编译。

```powershell
npm ci
npm run build
npm test
```

`npm test` 会重新构建，再运行本仓库的 Node.js 测试。若要本地构建 Windows x64 离线包，请在 PowerShell 7 中运行 `./scripts/package-windows.ps1 -OutputDirectory <new-directory>`。该脚本使用与 Node 配套的 npm，并获取 Node 运行时许可证。也可使用 `-RuntimeLicense` 提供许可证文件。

## 最短使用路径

```powershell
$env:CODEATLAS_HOME = Join-Path $PWD 'local/codeatlas-profile'
node dist/cli.js doctor
node dist/cli.js scope discover . --json
node dist/cli.js generate . --lang zh-CN --request-id first-run
```

把 `.` 换成要分析的 Git 仓库路径。生成命令固定源码版本并返回 Run ID。用 `node dist/cli.js run progress <run-id>` 查看进度。语义步骤需要配置获授权的宿主执行器。MCP 以 `node dist/cli.js mcp serve` 通过 stdio 启动，需领取和提交任务时，在授权的执行连接中配置 `CODEATLAS_HOST_EXECUTION=1`。可按宿主配置加载 [随包 Skills](skills)，分别用于生成、检索和维护。TypeScript 客户端可参考 [SDK 示例](examples/sdk-host.mjs)。

## 局限

复杂组合行为的语义核验以及默认返回的知识上下文仍可能不准确。整仓质量验证未通过，重要结论需对照固定源码核实。语义任务依赖宿主执行能力，关闭宿主后可查询已保存进度。

本快照来自标记为 `e84ffa43935292416c4c502d28d7321641346406` 的已核对源码归档。第三方许可证声明保留在 [third-party-licenses](third-party-licenses)。
