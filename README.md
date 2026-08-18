# DeepSeek Harness BotMesh

V0.1 是一个面向 DeepSeek Harness 的本地优先多 Bot 协作核心。它把 Bot 之间的协作从“自由聊天”提升为可恢复的 Team、Plan、Task、Mailbox、Handoff、Artifact、Approval 和 Audit 状态。

## 当前版本包含

- 持久化 Team 与 Bot Profile；
- 带依赖和能力匹配的 Task DAG；
- 本地 JSONL Mailbox，支持 claim/ack；
- `attemptId`、`handoffId` 和有限重试；
- 本地 Artifact Manifest 与 SHA-256；
- Approval Gate 和 Audit Log；
- DSH subagent adapter 接口，不把核心逻辑锁定到某个 DSH 预览版本；
- Node.js 内置测试，无运行时第三方依赖。

## 存储边界

运行时默认只写入本地工作区：

```text
<workspace>/.dsh-botmesh/
└── teams/<team-id>/
    ├── team.json
    ├── mailbox/<bot-id>.jsonl
    └── events/events.jsonl
```

Google Drive 只用于开发阶段的调研报告、大型测试数据、日志和归档；本版本不会自动上传用户运行数据，也不要求 Google OAuth。

## 本地运行

```bash
npm test
npm run smoke
```

## 设计边界

这是 V0.1 的领域核心，不是完整的 DSH Web 插件。`src/adapters/dsh-subagent.mjs` 定义了与 DSH `startContinuable/followup/interrupt` 对接的最小边界；正式接入具体 DSH 版本时，应在该 adapter 和插件入口层完成兼容，而不是修改 Task/Mailbox 真相模型。

## 参考资料

- DeepSeek Harness: https://github.com/deepseek-ai/deepseek-harness
- dsh-agent-teams: https://github.com/NanmiCoder/dsh-agent-teams
- Hermes Agent: https://github.com/NousResearch/hermes-agent
- Grok Bot overview: https://docs.x.ai/grok-bot/overview

