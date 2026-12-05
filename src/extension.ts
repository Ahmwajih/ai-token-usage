import * as vscode from 'vscode';
import { analyzeWorkspaceArchitecture, ArchitectureReport } from './projectAnalyzer';
import { scanLocalTokenLogs, ScanSummary } from './logScanner';
import {
  buildDashboardWebviewHtml,
  formatCompactTokens,
  getMotivationalTier,
} from './webviewHtml';

const VIEW_ID = 'ai-token-usage.dashboard';
const CMD_REFRESH = 'ai-token-usage.refresh';
const CMD_OPEN_DASHBOARD = 'ai-token-usage.openDashboard';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildHover7DaySvgDataUri(summary: ScanSummary, dailyGoal: number): string {
  const width = 294;
  const height = 92;
  const chartBottom = 72;
  const maxVal = Math.max(dailyGoal, ...summary.last7Days.map((d) => d.total), 1);
  const slotW = width / 7;
  const barW = 22;
  const goalY = (chartBottom - Math.min(56, (dailyGoal / maxVal) * 56)).toFixed(1);

  const bars = summary.last7Days
    .map((pt, idx) => {
      const barH = pt.total > 0 ? Math.max(4, Math.round((pt.total / maxVal) * 56)) : 2;
      const x = Math.round(idx * slotW + (slotW - barW) / 2);
      const y = chartBottom - barH;
      const hitGoal = pt.total >= dailyGoal && dailyGoal > 0;
      const fill = hitGoal ? '#64af4c' : '#6d9cfe';
      const opacity = pt.total > 0 ? '0.92' : '0.28';
      const valLabel = pt.total > 0 ? formatCompactTokens(pt.total) : '0';

      return `<g>
        <rect x="${x}" y="${y}" width="${barW}" height="${barH}" rx="3" fill="${fill}" fill-opacity="${opacity}" />
        <text x="${x + barW / 2}" y="${Math.max(10, y - 3)}" text-anchor="middle" fill="#9e9e9e" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="8.5">${escapeXml(valLabel)}</text>
        <text x="${x + barW / 2}" y="86" text-anchor="middle" fill="#9e9e9e" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="9.5">${escapeXml(pt.shortLabel)}</text>
      </g>`;
    })
    .join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="${width}" height="${height}" rx="6" fill="#808080" fill-opacity="0.08" />
    <line x1="8" y1="${goalY}" x2="${width - 8}" y2="${goalY}" stroke="#64af4c" stroke-opacity="0.45" stroke-dasharray="3 3" stroke-width="1" />
    ${bars}
  </svg>`;

  const base64 = Buffer.from(svg, 'utf8').toString('base64');
  return `data:image/svg+xml;base64,${base64}`;
}

function buildStatusHoverMarkdown(
  summary: ScanSummary,
  arch: ArchitectureReport | undefined,
  dailyGoal: number
): vscode.MarkdownString {
  const pct = dailyGoal > 0 ? Math.round((summary.today.total / dailyGoal) * 100) : 0;
  const tier = getMotivationalTier(pct);

  const md = new vscode.MarkdownString('', true);
  md.isTrusted = true;
  md.supportHtml = true;

  // 1. Motivational Progress Header
  md.appendMarkdown(`**${tier.headline}** — ${tier.message}\n\n`);
  md.appendMarkdown(
    `Today: **${summary.today.total.toLocaleString()}** / ${dailyGoal.toLocaleString()} tokens (**${pct}%**)\n\n`
  );
  md.appendMarkdown(`---\n\n`);

  // 2. Active Project & Architecture Summary
  if (arch) {
    const hubs = arch.modules.filter((m) => m.role === 'Hub').map((m) => `\`${m.id}\``);
    const hubLabel = hubs.length > 0 ? hubs.join(', ') : '_None detected_';
    md.appendMarkdown(
      `**Project (${arch.projectName})**: **${formatCompactTokens(summary.activeProjectTokensToday)}** today • ` +
        `**${arch.totalModules}** modules • **${arch.totalEdges}** dependency links  \n`
    );
    md.appendMarkdown(`Hub Modules (${arch.source}): ${hubLabel}\n\n`);
  } else {
    md.appendMarkdown(`_No workspace folder open — tracking global local AI CLI usage._\n\n`);
  }

  // 3. Inline SVG 7-Day Bar Chart
  const chartUri = buildHover7DaySvgDataUri(summary, dailyGoal);
  md.appendMarkdown(`![7-Day Token Usage](${chartUri})\n\n`);

  // 4. Daily Session Brief + Provider Breakdown Table
  if (summary.today.firstUsed && summary.today.lastUsed) {
    md.appendMarkdown(
      `**Session Brief**: Started \`${summary.today.firstUsed}\` → Last active \`${summary.today.lastUsed}\`\n\n`
    );
  } else {
    md.appendMarkdown(`**Session Brief**: _No active session recorded today_\n\n`);
  }

  const providers = Object.entries(summary.today.providers).sort((a, b) => b[1].total - a[1].total);
  if (providers.length > 0) {
    md.appendMarkdown(`| AI Tool | Input | Output | Total |\n`);
    md.appendMarkdown(`| :--- | ---: | ---: | ---: |\n`);
    for (const [tool, stats] of providers) {
      md.appendMarkdown(
        `| ${tool} | ${formatCompactTokens(stats.input)} | ${formatCompactTokens(stats.output)} | **${formatCompactTokens(stats.total)}** |\n`
      );
    }
    md.appendMarkdown(`\n`);
  }

  // 5. Weekly & Monthly Totals + Quick Actions
  md.appendMarkdown(
    `**Week (7d)**: \`${formatCompactTokens(summary.weekTotal)}\` &nbsp;•&nbsp; ` +
      `**Month (30d)**: \`${formatCompactTokens(summary.monthTotal)}\`\n\n`
  );
  md.appendMarkdown(
    `[$(refresh) Refresh](command:${CMD_REFRESH}) &nbsp;&nbsp;|&nbsp;&nbsp; ` +
      `[$(graph) Open Architecture & Graph](command:${CMD_OPEN_DASHBOARD})`
  );

  return md;
}

class DashboardViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private latestSummary?: ScanSummary;
  private latestArch?: ArchitectureReport;
  private latestGoal = 150000;

  constructor(private readonly onRefreshRequested: () => Promise<void>) {}

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [],
    };

    webviewView.webview.onDidReceiveMessage((msg: unknown) => {
      if (
        typeof msg === 'object' &&
        msg !== null &&
        (msg as { type?: string }).type === 'refresh'
      ) {
        void this.onRefreshRequested();
      }
    });

    webviewView.onDidDispose(() => {
      this.view = undefined;
    });

    this.render();
  }

  public updateState(
    summary: ScanSummary,
    arch: ArchitectureReport | undefined,
    dailyGoal: number
  ): void {
    this.latestSummary = summary;
    this.latestArch = arch;
    this.latestGoal = dailyGoal;
    this.render();
  }

  private render(): void {
    if (!this.view || !this.latestSummary) {
      return;
    }
    this.view.webview.html = buildDashboardWebviewHtml(
      this.latestSummary,
      this.latestArch,
      this.latestGoal
    );
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBarItem.name = 'AI Token Usage';
  statusBarItem.command = CMD_OPEN_DASHBOARD;
  statusBarItem.text = '$(pulse) 0 • 0%';
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  let refreshInFlight: Promise<void> | undefined;

  const getDailyGoal = (): number => {
    const cfg = vscode.workspace.getConfiguration('aiTokenUsage');
    const raw = cfg.get<number>('dailyGoal', 150000);
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
      ? Math.floor(raw)
      : 150000;
  };

  const getPrimaryWorkspaceRoot = (): string | undefined => {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      return undefined;
    }
    return folders[0].uri.fsPath;
  };

  const runRefresh = async (): Promise<void> => {
    if (refreshInFlight) {
      return refreshInFlight;
    }
    refreshInFlight = (async () => {
      try {
        const workspaceRoot = getPrimaryWorkspaceRoot();
        const storagePath = context.globalStorageUri.fsPath;
        const dailyGoal = getDailyGoal();

        const [arch, summary] = await Promise.all([
          Promise.resolve(analyzeWorkspaceArchitecture(workspaceRoot, storagePath)),
          scanLocalTokenLogs(workspaceRoot, storagePath),
        ]);

        const pct = dailyGoal > 0 ? Math.round((summary.today.total / dailyGoal) * 100) : 0;
        const todayCompact = formatCompactTokens(summary.today.total);

        if (arch) {
          const projCompact = formatCompactTokens(summary.activeProjectTokensToday);
          statusBarItem.text = `$(pulse) ${todayCompact} (${arch.projectName}: ${projCompact}) • ${pct}%`;
        } else {
          statusBarItem.text = `$(pulse) ${todayCompact} • ${pct}%`;
        }

        statusBarItem.tooltip = buildStatusHoverMarkdown(summary, arch, dailyGoal);
        dashboardProvider.updateState(summary, arch, dailyGoal);
      } finally {
        refreshInFlight = undefined;
      }
    })();
    return refreshInFlight;
  };

  const dashboardProvider = new DashboardViewProvider(runRefresh);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, dashboardProvider),
    vscode.commands.registerCommand(CMD_REFRESH, async () => {
      await runRefresh();
    }),
    vscode.commands.registerCommand(CMD_OPEN_DASHBOARD, async () => {
      await runRefresh();
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
    }),
    // Zero-polling lifecycle hooks
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void runRefresh();
    }),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) {
        void runRefresh();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('aiTokenUsage.dailyGoal')) {
        void runRefresh();
      }
    })
  );

  // Initial non-blocking refresh on startup
  void runRefresh();
}

export function deactivate(): void {
  // Zero background timers or open handles to dispose manually
}
