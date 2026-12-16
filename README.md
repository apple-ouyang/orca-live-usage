# Live Usage for Orca

Real-time decode speed (`tok/s`), prompt cache-hit rate, prefill tokens, TTFT / decode timing, and estimated turn cost across local AI coding agents, rendered in Orca's status bar and right sidebar panel.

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
- **Sidebar Panel**: KPI summary cards (Latest Speed, Cache Hit, Prefill, TTFT/Duration, Recent Cost), active Orca agent badges, provider filter chips, and per-turn token breakdowns (`In`, `Cache`, `Out`, `CWrite`, `Think`).
- **Trend Graph**: Dependency-free inline-SVG time series of decode speed (`tok/s`), cache-hit rate (`%`), and prefill tokens across recent turns, with a hover tooltip and an empty state. The worker accumulates a bounded history (last 200 turns, max 24 h) and persists it in the plugin's own storage, so trends survive panel reloads and worker restarts.
- **Prefill Tokens**: Prompt tokens sent to the model before generation — cached-prompt read plus fresh input — shown as a KPI card (latest turn plus window total) and plotted in the trend graph. Agents whose logs carry no prompt-token data report it as unavailable, never as `0`.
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
