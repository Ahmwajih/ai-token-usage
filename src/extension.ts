import * as vscode from 'vscode';
import { analyzeWorkspaceArchitecture, ArchitectureReport } from './projectAnalyzer';
import { RateWindow, scanLocalTokenLogs, ScanSummary } from './logScanner';
import {
  buildDashboardWebviewHtml,
  dashboardSignature,
  DashboardState,
  formatCompactTokens,
  getMotivationalTier,
} from './webviewHtml';

const VIEW_ID = 'ai-token-usage.dashboard';
const CMD_REFRESH = 'ai-token-usage.refresh';
const CMD_OPEN_DASHBOARD = 'ai-token-usage.openDashboard';
const CMD_SET_GOAL = 'ai-token-usage.setGoal';

type StatusMode = 'auto' | 'fiveHour' | 'today';

interface Settings {
  goalSetting: number;
  statusBarMode: StatusMode;
  refreshSeconds: number;
  claudeLimit: number;
}

function readSettings(): Settings {
  const cfg = vscode.workspace.getConfiguration('aiTokenUsage');
  const num = (key: string, def: number): number => {
    const v = cfg.get<number>(key, def);
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : def;
  };
  const mode = cfg.get<string>('statusBarMode', 'auto');
  return {
    goalSetting: num('dailyGoal', 0),
    statusBarMode: mode === 'fiveHour' || mode === 'today' ? mode : 'auto',
    refreshSeconds: num('refreshIntervalSeconds', 60),
    claudeLimit: num('claudeFiveHourTokenLimit', 0),
  };
}

export function parseTokenAmount(value: string): number | undefined {
  const m = /^\s*([\d.,_]+)\s*([kKmMbB]?)\s*$/.exec(value);
  if (!m) {
    return undefined;
  }
  const num = parseFloat(m[1].replace(/[,_]/g, ''));
  if (!Number.isFinite(num) || num <= 0) {
    return undefined;
  }
  const mult: Record<string, number> = { '': 1, k: 1e3, m: 1e6, b: 1e9 };
  return Math.round(num * mult[m[2].toLowerCase()]);
}

function windowShort(min: number): string {
  if (min === 300) {
    return '5h';
  }
  if (min === 10080) {
    return '7d';
  }
  if (min >= 1440) {
    return `${Math.round(min / 1440)}d`;
  }
  if (min >= 60) {
    return `${Math.round(min / 60)}h`;
  }
  return `${min}m`;
}

function liveWindow(w: RateWindow | undefined, now: number): { pct: number; resetsAt?: number; minutes: number } | undefined {
  if (!w) {
    return undefined;
  }
  if (w.resetsAt && w.resetsAt <= now) {
    return { pct: 0, minutes: w.windowMinutes };
  }
  return { pct: Math.round(w.usedPercent), resetsAt: w.resetsAt, minutes: w.windowMinutes };
}

function fmtDuration(ms: number): string {
  if (ms <= 0) {
    return 'now';
  }
  const m = Math.round(ms / 60000);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const mm = m % 60;
  if (d > 0) {
    return `${d}d ${h}h`;
  }
  if (h > 0) {
    return `${h}h ${mm}m`;
  }
  return `${mm}m`;
}

function fmtClock(ms: number): string {
  const d = new Date(ms);
  const day = ms - Date.now() > 86_400_000 ? `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ` : '';
  return `${day}${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function meter(pct: number): string {
  const filled = Math.max(0, Math.min(10, Math.round(pct / 10)));
  return '▰'.repeat(filled) + '▱'.repeat(10 - filled);
}

function computeStatus(
  summary: ScanSummary,
  settings: Settings
): { text: string; level: 'ok' | 'warn' | 'crit' } {
  const now = Date.now();
  const mode = settings.statusBarMode;
  const level = (pct: number): 'ok' | 'warn' | 'crit' => (pct >= 95 ? 'crit' : pct >= 80 ? 'warn' : 'ok');

  if (mode !== 'today') {
    const codex = summary.rateLimits.find((r) => r.provider === 'Codex CLI');
    const p = liveWindow(codex?.primary, now);
    const s = liveWindow(codex?.secondary, now);
    if (p) {
      let text = `$(pulse) ${windowShort(p.minutes)} ${p.pct}%`;
      if (mode === 'auto' && s) {
        text += ` · ${windowShort(s.minutes)} ${s.pct}%`;
      }
      return { text, level: level(Math.max(p.pct, s?.pct ?? 0)) };
    }
    const c = summary.claude;
    if (c) {
      if (c.active && c.endMs > now) {
        const limit = settings.claudeLimit > 0 ? settings.claudeLimit : c.peakTokens;
        if (limit > 0) {
          const pct = Math.round((c.tokens / limit) * 100);
          return { text: `$(pulse) 5h ${pct}%`, level: level(pct) };
        }
        return { text: `$(pulse) 5h ${formatCompactTokens(c.tokens)}`, level: 'ok' };
      }
      return { text: `$(pulse) 5h 0%`, level: 'ok' };
    }
  }
  return { text: `$(pulse) ${formatCompactTokens(summary.today.total)}`, level: 'ok' };
}

function buildHover7DaySvgDataUri(summary: ScanSummary, goal: number): string {
  const width = 294;
  const height = 92;
  const bottom = 72;
  const maxVal = Math.max(goal, ...summary.last7Days.map((d) => d.total), 1);
  const slot = width / 7;
  const barW = 22;
  const goalY = (bottom - Math.min(56, (goal / maxVal) * 56)).toFixed(1);
  const bars = summary.last7Days
    .map((pt, i) => {
      const h = pt.total > 0 ? Math.max(4, Math.round((pt.total / maxVal) * 56)) : 2;
      const x = Math.round(i * slot + (slot - barW) / 2);
      const y = bottom - h;
      const fill = pt.total >= goal ? '#64af4c' : '#6d9cfe';
      return `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="3" fill="${fill}" fill-opacity="${pt.total > 0 ? 0.92 : 0.28}"/>
        <text x="${x + barW / 2}" y="${Math.max(10, y - 3)}" text-anchor="middle" fill="#9e9e9e" font-family="monospace" font-size="8.5">${pt.total > 0 ? formatCompactTokens(pt.total) : ''}</text>
        <text x="${x + barW / 2}" y="86" text-anchor="middle" fill="#9e9e9e" font-family="sans-serif" font-size="9.5">${pt.shortLabel}</text>`;
    })
    .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <line x1="8" y1="${goalY}" x2="${width - 8}" y2="${goalY}" stroke="#64af4c" stroke-opacity="0.45" stroke-dasharray="3 3"/>${bars}</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

function buildTooltip(
  summary: ScanSummary,
  arch: ArchitectureReport | undefined,
  goal: number,
  goalIsAuto: boolean,
  settings: Settings
): vscode.MarkdownString {
  const now = Date.now();
  const md = new vscode.MarkdownString('', true);
  md.isTrusted = true;
  md.supportHtml = true;

  md.appendMarkdown(`**AI Token Pulse**\n\n`);

  const codex = summary.rateLimits.find((r) => r.provider === 'Codex CLI');
  if (codex) {
    md.appendMarkdown(`**Codex CLI**${codex.planType ? ` · ${codex.planType}` : ''}  \n`);
    for (const w of [codex.primary, codex.secondary]) {
      const lw = liveWindow(w, now);
      if (!lw) {
        continue;
      }
      const reset = lw.resetsAt ? ` · resets in ${fmtDuration(lw.resetsAt - now)} (${fmtClock(lw.resetsAt)})` : ' · reset';
      md.appendMarkdown(`\`${windowShort(lw.minutes).padEnd(3)}\` ${meter(lw.pct)} **${lw.pct}%**${reset}  \n`);
    }
    md.appendMarkdown(`_Updated ${fmtDuration(now - codex.capturedAt)} ago_\n\n`);
  }

  const c = summary.claude;
  if (c) {
    if (c.active && c.endMs > now) {
      const limit = settings.claudeLimit > 0 ? settings.claudeLimit : c.peakTokens;
      const pct = limit > 0 ? Math.round((c.tokens / limit) * 100) : 0;
      const basis = settings.claudeLimit > 0 ? 'of your limit' : 'of busiest block';
      md.appendMarkdown(
        `**Claude Code** · 5h block  \n\`5h \` ${meter(pct)} **${formatCompactTokens(c.tokens)}** (${pct}% ${basis}) · resets in ${fmtDuration(c.endMs - now)} (${fmtClock(c.endMs)})  \n`
      );
    } else {
      md.appendMarkdown(`**Claude Code** · no active 5h block  \n`);
    }
    md.appendMarkdown(`Last 7 days: **${formatCompactTokens(c.weekTokens)}**\n\n`);
  }

  if (!codex && !c) {
    md.appendMarkdown(`_No limit data yet. Codex CLI writes your 5h and weekly limits to its logs after your first prompt._\n\n`);
  }

  md.appendMarkdown(`---\n\n`);
  const pct = goal > 0 ? Math.round((summary.today.total / goal) * 100) : 0;
  const tier = getMotivationalTier(pct);
  md.appendMarkdown(
    `**Today** ${formatCompactTokens(summary.today.total)} / ${formatCompactTokens(goal)}${goalIsAuto ? ' (auto)' : ''} · **${pct}%** · ${tier.headline}  \n`
  );
  if (summary.today.firstUsed && summary.today.lastUsed) {
    md.appendMarkdown(`Active ${summary.today.firstUsed} → ${summary.today.lastUsed}`);
    if (arch) {
      md.appendMarkdown(` · ${arch.projectName}: ${formatCompactTokens(summary.activeProjectTokensToday)}`);
    }
    md.appendMarkdown(`\n\n`);
  }
  const providers = Object.entries(summary.today.providers).sort((a, b) => b[1].total - a[1].total);
  if (providers.length > 0) {
    md.appendMarkdown(`| Tool | Input | Output | Total |\n| :--- | ---: | ---: | ---: |\n`);
    for (const [tool, s] of providers) {
      md.appendMarkdown(
        `| ${tool} | ${formatCompactTokens(s.input)} | ${formatCompactTokens(s.output)} | **${formatCompactTokens(s.total)}** |\n`
      );
    }
    md.appendMarkdown(`\n`);
  }
  md.appendMarkdown(`![Last 7 days](${buildHover7DaySvgDataUri(summary, goal)})\n\n`);
  md.appendMarkdown(
    `Week **${formatCompactTokens(summary.weekTotal)}** · Month **${formatCompactTokens(summary.monthTotal)}**\n\n`
  );
  md.appendMarkdown(
    `[$(graph) Dashboard](command:${CMD_OPEN_DASHBOARD}) · [$(refresh) Refresh](command:${CMD_REFRESH}) · [$(target) Set goal](command:${CMD_SET_GOAL})`
  );
  return md;
}

class DashboardViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private state?: DashboardState;
  private renderedSignature = '';

  constructor(private readonly onMessage: (type: string) => void) {}

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.renderedSignature = '';
    webviewView.webview.options = { enableScripts: true, localResourceRoots: [] };
    webviewView.webview.onDidReceiveMessage((msg: unknown) => {
      if (typeof msg === 'object' && msg !== null && typeof (msg as { type?: unknown }).type === 'string') {
        this.onMessage((msg as { type: string }).type);
      }
    });
    webviewView.onDidDispose(() => {
      this.view = undefined;
    });
    this.render();
  }

  public update(state: DashboardState): void {
    this.state = state;
    this.render();
  }

  private render(): void {
    if (!this.view || !this.state) {
      return;
    }
    const sig = dashboardSignature(this.state);
    if (sig === this.renderedSignature) {
      return; // nothing changed: keep the user's scroll, month and selection untouched
    }
    this.renderedSignature = sig;
    this.view.webview.html = buildDashboardWebviewHtml(this.state);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.name = 'AI Token Pulse';
  statusBarItem.command = CMD_OPEN_DASHBOARD;
  statusBarItem.text = '$(pulse)';
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  let refreshInFlight: Promise<void> | undefined;
  let lastGoal = { goal: 150000, auto: true };

  const workspaceRoot = (): string | undefined => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  const promptForGoal = async (): Promise<void> => {
    const value = await vscode.window.showInputBox({
      title: 'Daily token goal',
      prompt: 'Type a goal like 500k, 2M or 3500000. Leave empty to let it adapt to your usage automatically.',
      value: lastGoal.auto ? '' : String(lastGoal.goal),
      placeHolder: `Automatic (currently ${formatCompactTokens(lastGoal.goal)})`,
      validateInput: (v) =>
        v.trim() === '' || parseTokenAmount(v) !== undefined ? undefined : 'Use a number, optionally with k, M or B (e.g. 750k, 2.5M)',
    });
    if (value === undefined) {
      return;
    }
    const parsed = value.trim() === '' ? 0 : parseTokenAmount(value) ?? 0;
    await vscode.workspace.getConfiguration('aiTokenUsage').update('dailyGoal', parsed, vscode.ConfigurationTarget.Global);
    void vscode.window.setStatusBarMessage(
      parsed > 0 ? `Daily goal set to ${formatCompactTokens(parsed)}` : 'Daily goal set to automatic',
      3000
    );
  };

  const dashboard = new DashboardViewProvider((type) => {
    if (type === 'refresh') {
      void runRefresh();
    } else if (type === 'setGoal') {
      void promptForGoal();
    }
  });

  const runRefresh = async (): Promise<void> => {
    if (refreshInFlight) {
      return refreshInFlight;
    }
    refreshInFlight = (async () => {
      try {
        const root = workspaceRoot();
        const storage = context.globalStorageUri.fsPath;
        const settings = readSettings();
        const arch = analyzeWorkspaceArchitecture(root, storage);
        const summary = await scanLocalTokenLogs(root, storage);
        const goal = settings.goalSetting > 0 ? settings.goalSetting : summary.autoGoal;
        const goalIsAuto = settings.goalSetting <= 0;
        lastGoal = { goal, auto: goalIsAuto };

        const status = computeStatus(summary, settings);
        statusBarItem.text = status.text;
        statusBarItem.backgroundColor =
          status.level === 'crit'
            ? new vscode.ThemeColor('statusBarItem.errorBackground')
            : status.level === 'warn'
              ? new vscode.ThemeColor('statusBarItem.warningBackground')
              : undefined;
        statusBarItem.tooltip = buildTooltip(summary, arch, goal, goalIsAuto, settings);
        dashboard.update({ summary, arch, goal, goalIsAuto, claudeLimit: settings.claudeLimit });
      } catch (err) {
        statusBarItem.text = '$(pulse) —';
        statusBarItem.tooltip = `AI Token Pulse could not read local logs: ${String(err)}`;
      } finally {
        refreshInFlight = undefined;
      }
    })();
    return refreshInFlight;
  };

  // Light periodic refresh so limits stay current while you work in the terminal.
  // Each tick only reads newly appended bytes, and it is skipped while VS Code is not focused.
  let timer: NodeJS.Timeout | undefined;
  const scheduleTimer = (): void => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    const secs = readSettings().refreshSeconds;
    if (secs > 0) {
      timer = setInterval(() => {
        if (vscode.window.state.focused) {
          void runRefresh();
        }
      }, Math.max(15, secs) * 1000);
    }
  };
  scheduleTimer();
  context.subscriptions.push({ dispose: () => timer && clearInterval(timer) });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, dashboard),
    vscode.commands.registerCommand(CMD_REFRESH, () => runRefresh()),
    vscode.commands.registerCommand(CMD_SET_GOAL, () => promptForGoal()),
    vscode.commands.registerCommand(CMD_OPEN_DASHBOARD, async () => {
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      await runRefresh();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void runRefresh()),
    vscode.window.onDidChangeWindowState((s) => {
      if (s.focused) {
        void runRefresh();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('aiTokenUsage')) {
        scheduleTimer();
        void runRefresh();
      }
    })
  );

  void runRefresh();
}

export function deactivate(): void {
  // Timers and listeners are disposed through context.subscriptions.
}
