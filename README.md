# AI Token Usage — Local Claude, Codex & Gemini Tracker

100% local, zero-network, privacy-first VS Code extension that tracks **5-hour and 7-day weekly rate limits** for **OpenAI Codex CLI** & **Claude Code**, daily/monthly token usage across **Claude Code**, **Codex CLI**, **Gemini CLI**, and custom local AI tools, an interactive **monthly history calendar**, and a clear **layered codebase dependency map**.

![AI Token Usage — Limits, History Calendar & Codebase Map](https://raw.githubusercontent.com/Ahmwajih/ai-token-usage/main/media/dashboard-preview.png)

## What's New in v1.1.0

- **Live 5-Hour & 7-Day Rate Limits**: Reads exact `rate_limits` percentages and reset countdowns directly from OpenAI Codex CLI session logs (`5h` primary & `7d` weekly windows + plan badge) and estimates Claude Code 5-hour session blocks & rolling 7-day totals.
- **Compact Status Bar Pill**: Shows `5h 42% · 7d 18%` (or ultra-compact `5h 42%`) in the bottom bar with automatic warning/critical color highlights—hover for full meters, reset times, and 7-day SVG chart.
- **Auto-Adapting or Custom Daily Goal**: Automatically scales your daily token goal to your real 30-day usage (whether 200k or 25M tokens), or click **Change** in the dashboard (`AI Token Usage: Set Daily Token Goal`) to enter `500k`, `2M`, `10M`, etc.
- **Interactive Monthly Calendar**: Browse month-by-month (`‹` / `›`), see numbered days, hover any date for exact tokens & goal %, and click any day to inspect its session window and per-tool breakdown.
- **Clear Layered Codebase Map**: Ranked **Where AI tokens went (30d)** bars plus an interactive top-to-bottom dependency diagram (**Entry Points → Connectors → Shared Core → Leaves**) with directional arrows—click any module to highlight `Imports →` (blue) and `← Imported by` (orange).

## Supported Local Log Sources (100% Offline, Read-Only)

- **OpenAI Codex CLI**: `~/.codex/sessions/**/*.jsonl` & `archived_sessions` (or `$CODEX_HOME`)
- **Claude Code**: `~/.claude/projects/**/*.jsonl` & `~/.config/claude/projects` (or `$CLAUDE_CONFIG_DIR`)
- **Gemini CLI**: `~/.gemini/tmp/**/*.jsonl` & `chats/session-*.json`
- **Custom Local Tools**: `~/.ai-token-usage/custom/*.jsonl`

## Commands

- `AI Token Usage: Open Dashboard` (`ai-token-usage.openDashboard`)
- `AI Token Usage: Refresh Usage & Limits` (`ai-token-usage.refresh`)
- `AI Token Usage: Set Daily Token Goal` (`ai-token-usage.setGoal`)

## Extension Settings

| Setting | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `aiTokenUsage.dailyGoal` | `number` | `0` *(Auto)* | `0` adapts automatically to your last 30 days, or set any custom token target. |
| `aiTokenUsage.statusBarMode` | `string` | `"auto"` | `"auto"` (`5h % · 7d %`), `"fiveHour"` (`5h %` only), or `"today"` (today's tokens). |
| `aiTokenUsage.refreshIntervalSeconds` | `number` | `60` | Seconds between incremental log checks while VS Code is focused (`0` to disable). |
| `aiTokenUsage.claudeFiveHourTokenLimit` | `number` | `0` *(Auto)* | Optional 5-hour Claude Code token cap (`0` compares against your busiest 5h block). |

## License

MIT
