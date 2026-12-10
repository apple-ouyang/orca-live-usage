# Live Usage for Orca

Real-time decode speed (`tok/s`), prompt cache-hit rate, TTFT / decode timing, and estimated turn cost across local AI coding agents, rendered in Orca's status bar and right sidebar panel.

## Supported Agents

Reads bounded tails of local session logs on disk (zero network requests, zero API keys required):

- **Claude Code** (`~/.claude/projects/**/*.jsonl`)
- **Codex** (`~/.codex/sessions/**/*.jsonl`, `~/.codex/archived_sessions/**/*.jsonl`)
- **Pi** (`~/.pi/agent/sessions/*/*.jsonl`)
- **Grok** (`~/.grok/sessions/*.jsonl`)
- **DSH** (`~/.dsh/sessions/*.jsonl` / `.jsonl.zst`)
- **Droid** (`~/.factory/sessions/**/*.jsonl`)

## Features

- **Status Bar Pill**: Live decode speed, cache hit rate with color tone (`>=85%` good, `50–84%` warn, `<50%` low), and hover tooltip with local timestamps.
- **Event-Driven Refresh**: Bounded per-provider log watchers trigger a debounced refresh on new log activity; periodic polling remains as a fallback.
- **Sidebar Panel**: KPI summary cards (Latest Speed, Cache Hit, TTFT/Duration, Recent Cost), active Orca agent badges, provider filter chips, and per-turn token breakdowns (`In`, `Cache`, `Out`, `CWrite`, `Think`).
- **Auto-Refresh**: Polls at a configurable interval (default 10s) and refreshes immediately when an Orca agent finishes a turn (`agent.status.changed`).
- **Bilingual UI**: English and Simplified Chinese (`Follow Orca` locale by default).

## Installation

Install directly from Orca Settings → Plugins or via the Orca CLI:

```bash
orca plugin install apple-ouyang/orca-live-usage
```

## Development & Tests

```bash
node --test index.test.mjs
orca plugin validate .
```

## License

MIT
