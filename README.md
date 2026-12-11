# Orca 实时用量

实时解码速度（`tok/s`）、提示缓存命中率、首字延迟 / 生成耗时，以及近期回合估算费用，汇总本地 AI 编码 Agent 的会话日志，并显示在 Orca 状态栏和右侧面板中。

## 支持的 Agent

插件只读取本地会话日志的有界尾部，不发起网络请求，也不需要 API Key：

- **Claude Code**（`~/.claude/projects/**/*.jsonl`）
- **Codex**（`~/.codex/sessions/**/*.jsonl`、`~/.codex/archived_sessions/**/*.jsonl`）
- **Pi**（`~/.pi/agent/sessions/*/*.jsonl`）
- **Grok**（`~/.grok/sessions/*.jsonl`）
- **DSH**（`~/.dsh/sessions/*.jsonl` / `.jsonl.zst`）
- **Droid**（`~/.factory/sessions/**/*.jsonl`）

## 功能

- **状态栏指标**：显示实时解码速度和缓存命中率；命中率按颜色分级（`>=85%` 正常，`50–84%` 需注意，`<50%` 偏低），悬停可查看本地时间和明细。
- **流式刷新**：按 Provider 监听有界目录中的日志变化，新日志到达后经过 150ms 防抖触发刷新，合并短时间内的多次变更。
- **轮询兜底**：默认每 60 秒轮询一次；文件监听不可用时仍会持续刷新数据。
- **侧边面板**：展示最新速度、缓存命中、首字延迟 / 总耗时、近期费用等 KPI，当前 Orca Agent 状态，Provider 过滤按钮，以及每个回合的输入、缓存、输出、写缓存和思考 token 明细。
- **即时响应**：Orca Agent 完成或进入等待状态时会立即触发一次简短防抖刷新。

## 安装

在 Orca 设置 → 插件中安装，或使用 Orca CLI：

```bash
orca plugin install EvenToss/orca-live-usage
```

开发目录也可由 Orca 插件加载器热重载，便于本地验证。

## 验证方法

1. 启动 Orca 并启用插件，确认状态栏出现实时用量数据。
2. 在某个支持的 Agent 中产生新回合；支持文件监听的环境应在 150ms 防抖后很快更新，文件监听不可用则在下一个轮询周期更新。
3. 打开侧边面板，检查 KPI、Agent 状态、Provider 过滤和回合明细是否刷新。

## 开发与测试

```bash
node --test index.test.mjs
orca plugin validate .
```

## 许可证

MIT
