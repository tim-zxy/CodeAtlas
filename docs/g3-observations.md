# 核验观察记录

在同一语义 G3 会话中先记录固定源码与相邻条件的实际结果，再对照冻结稿各处的说法，最后调用原来的核验提交工具。两步均使用原核验租约。CodeAtlas 的 `draft-sections` 和 `draft-section` 交付正文，`read` 交付固定源码。版本相关行为应写明依赖版本。用内部实参或中间状态作为结果时，注明所观察的阶段。

可选的本地检查器使用 UTF-8 冻结 Markdown 和一个 JSON 文件。它检查记录能否绑定回原文及实际交付区间。`bound` 表示引用已绑定，技术结论仍由核验者判断。

```powershell
node scripts/g3-observations.mjs frozen.md observations.json
```

- `binding` 包含 `draftHash`、`taskId`、`leaseId`、`epoch`、`snapshotId`。`draftHash` 是传入原文的 SHA-256。
- `receipts` 收集实际完成的 `read`。每条含 `action: "read"`、`status: "completed"`、对应的 task、lease、epoch 和 snapshot 字段，以及原始 `result`，包括仓库、提交、可选来源视图、路径、实际 inclusive `start` / `end`、`content` 和 `contentHash`。使用未经编号的源文本。
- `observations` 中每项包含 `targets`、`phase`、`variable`、`baseline`、`boundary`。`targets` 逐个记录原文 `excerpt` 和它在全文的零基 UTF-16 `offset`。两个观测臂各记录实际 `phase`、`condition`、`result` 和 `evidence`。两臂的 `state` 为相同键的标量对象，只比较 `variable` 指定的因素。两种条件可以得到相同结果。每个 evidence 对象带 `repositoryId`、`commit`、可选 `sourceView`、`path` 和 inclusive `start` / `end`。

缺少依据、跨阶段、记录的变量不止一项变化、漏绑完全相同的原句均报告 `unresolved`。同义改写与状态记录的完整性仍需独立复核。如果一个分支没有到达目标阶段，单独核实到达条件，并记录实际发生的阶段。上一版记录可以读取，缺少阶段或状态字段会保留为未决。

观察文件和源码回包可含仓库内容。保留在获准的环境内。检查器的完整样例使用合成数据，见随源码提供的 `test/g3-observations.test.mjs`。
