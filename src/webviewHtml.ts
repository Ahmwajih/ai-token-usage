import { ArchitectureReport, ModuleRole } from './projectAnalyzer';
import { ScanSummary } from './logScanner';

export interface MotivationalTier {
  badge: string;
  headline: string;
  message: string;
  emoji: string;
}

export function getMotivationalTier(pct: number): MotivationalTier {
  if (pct >= 100) {
    return {
      emoji: '🏆',
      badge: 'Goal Reached!',
      headline: '🏆 Goal Reached!',
      message: 'You are stronger — you reached your daily goal!',
    };
  }
  if (pct >= 75) {
    return {
      emoji: '🔥',
      badge: 'Almost There',
      headline: '🔥 Almost There',
      message: 'Strong momentum! Almost at 100%.',
    };
  }
  if (pct >= 40) {
    return {
      emoji: '⚡',
      badge: 'In the Zone',
      headline: '⚡ In the Zone',
      message: 'Steady deep work. Keep going!',
    };
  }
  return {
    emoji: '🌱',
    badge: 'Fresh Start',
    headline: '🌱 Fresh Start',
    message: 'Ready when you are — every prompt counts.',
  };
}

export function formatCompactTokens(count: number): string {
  if (count >= 1_000_000) {
    const val = count / 1_000_000;
    return `${val >= 10 ? val.toFixed(1) : val.toFixed(2).replace(/\.?0+$/, '')}M`;
  }
  if (count >= 1_000) {
    const val = count / 1_000;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(count);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function roleColorVar(role: ModuleRole): string {
  switch (role) {
    case 'Hub':
      return 'var(--vscode-charts-orange, #ffce2f)';
    case 'Entry':
      return 'var(--vscode-charts-green, #64af4c)';
    case 'Bridge':
      return 'var(--vscode-charts-purple, #b180d7)';
    case 'Leaf':
      return 'var(--vscode-charts-blue, #6d9cfe)';
  }
}

function buildRadialArchitectureSvg(
  arch: ArchitectureReport | undefined,
  moduleTokens: Record<string, number>
): string {
  if (!arch || arch.modules.length === 0) {
    return `<div class="empty-state">Open a workspace folder with supported source files to visualize its module dependency graph and AI token attribution.</div>`;
  }

  const width = 320;
  const height = 240;
  const cx = width / 2;
  const cy = height / 2;
  const radius = arch.modules.length === 1 ? 0 : 82;

  const maxFiles = Math.max(1, ...arch.modules.map((m) => m.fileCount));
  const positions = new Map<string, { x: number; y: number; r: number }>();

  arch.modules.forEach((mod, idx) => {
    const angle = (2 * Math.PI * idx) / arch.modules.length - Math.PI / 2;
    const x = arch.modules.length === 1 ? cx : cx + radius * Math.cos(angle);
    const y = arch.modules.length === 1 ? cy : cy + radius * Math.sin(angle);
    const r = Math.round(9 + (mod.fileCount / maxFiles) * 9);
    positions.set(mod.id, { x, y, r });
  });

  const edgeLines = arch.edges
    .map((e) => {
      const from = positions.get(e.from);
      const to = positions.get(e.to);
      if (!from || !to) {
        return '';
      }
      const strokeW = Math.min(3, 1 + Math.log2(e.weight + 1) * 0.5).toFixed(2);
      return `<line x1="${from.x.toFixed(1)}" y1="${from.y.toFixed(1)}" x2="${to.x.toFixed(1)}" y2="${to.y.toFixed(1)}" stroke="var(--color-border-strong)" stroke-width="${strokeW}" stroke-opacity="0.55" />`;
    })
    .join('');

  const nodeCircles = arch.modules
    .map((mod) => {
      const pos = positions.get(mod.id)!;
      const color = roleColorVar(mod.role);
      const attributed = moduleTokens[mod.id] ?? 0;
      const shortName = mod.id.length > 13 ? mod.id.slice(0, 12) + '…' : mod.id;
      const labelY = pos.y < cy ? pos.y - pos.r - 5 : pos.y + pos.r + 11;
      const tip = `${mod.id} • Role: ${mod.role} • ${mod.fileCount} files (in:${mod.inDegree} out:${mod.outDegree}) • Attributed: ${formatCompactTokens(attributed)} tokens`;

      return `<g class="arch-node" tabindex="0" data-tip="${escapeHtml(tip)}">
        <circle cx="${pos.x.toFixed(1)}" cy="${pos.y.toFixed(1)}" r="${pos.r}" fill="${color}" fill-opacity="0.22" stroke="${color}" stroke-width="1.75" />
        <circle cx="${pos.x.toFixed(1)}" cy="${pos.y.toFixed(1)}" r="3" fill="${color}" />
        <text x="${pos.x.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" class="node-label">${escapeHtml(shortName)}</text>
      </g>`;
    })
    .join('');

  return `
    <div class="graph-wrap">
      <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="Module dependency radial graph">
        ${edgeLines}
        ${nodeCircles}
      </svg>
      <div id="arch-tooltip" class="arch-inspector">Hover a module node to inspect files, degree, and attributed tokens.</div>
      <div class="legend-row">
        <span class="legend-item"><i style="background:var(--vscode-charts-orange, #ffce2f)"></i>Hub</span>
        <span class="legend-item"><i style="background:var(--vscode-charts-green, #64af4c)"></i>Entry</span>
        <span class="legend-item"><i style="background:var(--vscode-charts-purple, #b180d7)"></i>Bridge</span>
        <span class="legend-item"><i style="background:var(--vscode-charts-blue, #6d9cfe)"></i>Leaf</span>
      </div>
    </div>
  `;
}

function build7DayChartSvg(summary: ScanSummary, dailyGoal: number): string {
  const width = 300;
  const height = 112;
  const chartBottom = 88;
  const maxVal = Math.max(dailyGoal, ...summary.last7Days.map((d) => d.total), 1);
  const slotW = width / 7;
  const barW = 22;

  const goalY = chartBottom - Math.min(72, (dailyGoal / maxVal) * 72);

  const bars = summary.last7Days
    .map((pt, idx) => {
      const barH = pt.total > 0 ? Math.max(4, Math.round((pt.total / maxVal) * 72)) : 2;
      const x = Math.round(idx * slotW + (slotW - barW) / 2);
      const y = chartBottom - barH;
      const hitGoal = pt.total >= dailyGoal && dailyGoal > 0;
      const fill = hitGoal
        ? 'var(--vscode-charts-green, #64af4c)'
        : 'var(--vscode-charts-blue, #6d9cfe)';
      const valText = pt.total > 0 ? formatCompactTokens(pt.total) : '0';

      return `<g>
        <title>${escapeHtml(pt.date)}: ${pt.total.toLocaleString()} tokens</title>
        <rect x="${x}" y="${y}" width="${barW}" height="${barH}" rx="4" fill="${fill}" fill-opacity="${pt.total > 0 ? '0.9' : '0.22'}" />
        <text x="${x + barW / 2}" y="${Math.max(11, y - 4)}" text-anchor="middle" class="bar-val">${escapeHtml(valText)}</text>
        <text x="${x + barW / 2}" y="104" text-anchor="middle" class="bar-day">${escapeHtml(pt.shortLabel)}</text>
      </g>`;
    })
    .join('');

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="7-day token usage bar chart">
    <line x1="8" y1="${goalY.toFixed(1)}" x2="${width - 8}" y2="${goalY.toFixed(1)}" stroke="var(--vscode-charts-green, #64af4c)" stroke-opacity="0.35" stroke-dasharray="3 3" stroke-width="1" />
    ${bars}
  </svg>`;
}

function build28DayHeatmapHtml(summary: ScanSummary, dailyGoal: number): string {
  const cells = summary.last28Days
    .map((pt) => {
      let level = 0;
      if (pt.total > 0) {
        const ratio = dailyGoal > 0 ? pt.total / dailyGoal : 0.5;
        if (ratio >= 1) {
          level = 4;
        } else if (ratio >= 0.65) {
          level = 3;
        } else if (ratio >= 0.3) {
          level = 2;
        } else {
          level = 1;
        }
      }
      const title = `${pt.date} (${pt.shortLabel}): ${pt.total.toLocaleString()} tokens`;
      return `<div class="heat-cell lvl-${level}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}"></div>`;
    })
    .join('');

  return `<div class="heatmap-grid">${cells}</div>`;
}

export function buildDashboardWebviewHtml(
  summary: ScanSummary,
  arch: ArchitectureReport | undefined,
  dailyGoal: number
): string {
  const rawPct = dailyGoal > 0 ? Math.round((summary.today.total / dailyGoal) * 100) : 0;
  const clampedPct = Math.max(0, Math.min(100, rawPct));
  const tier = getMotivationalTier(rawPct);

  const ringR = 42;
  const circumference = 2 * Math.PI * ringR;
  const dashOffset = circumference * (1 - clampedPct / 100);
  const ringStroke =
    rawPct >= 100
      ? 'var(--vscode-charts-green, #64af4c)'
      : 'var(--vscode-charts-blue, #6d9cfe)';

  const providers = Object.entries(summary.today.providers).sort((a, b) => b[1].total - a[1].total);
  const providerRows =
    providers.length > 0
      ? providers
          .map(
            ([name, stats]) => `<tr>
              <td>${escapeHtml(name)}</td>
              <td class="num">${formatCompactTokens(stats.input)}</td>
              <td class="num">${formatCompactTokens(stats.output)}</td>
              <td class="num strong">${formatCompactTokens(stats.total)}</td>
            </tr>`
          )
          .join('')
      : `<tr><td colspan="4" class="muted-cell">No local AI CLI sessions recorded yet today.</td></tr>`;

  const sessionRange =
    summary.today.firstUsed && summary.today.lastUsed
      ? `${summary.today.firstUsed} → ${summary.today.lastUsed}`
      : 'No active session today';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
  <title>AI Token Usage</title>
  <style>
    /* Meta Astryx Design System semantic tokens bridged onto VS Code native theme variables */
    :root {
      color-scheme: light dark;
      --font-sans: 'Figtree', var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
      --font-mono: ui-monospace, "SF Mono", "JetBrains Mono", var(--vscode-editor-font-family, monospace);
      --radius-inner: 6px;
      --radius-element: 10px;
      --radius-container: 12px;
      --radius-full: 9999px;
      --motion-fast: 125ms cubic-bezier(0.2, 0, 0, 1);

      --color-bg-body: var(--vscode-sideBar-background, #1b1b1b);
      --color-bg-card: var(--vscode-sideBarSectionHeader-background, rgba(255, 255, 255, 0.04));
      --color-text-primary: var(--vscode-foreground, #f1f1f1);
      --color-text-secondary: var(--vscode-descriptionForeground, #9e9e9e);
      --color-border: var(--vscode-widget-border, rgba(128, 128, 128, 0.18));
      --color-border-strong: rgba(140, 140, 140, 0.42);
      --color-accent: var(--vscode-foreground, #f1f1f1);
      --color-on-accent: var(--vscode-sideBar-background, #111111);
      --color-overlay-hover: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.12));
      --bezel-rim: inset 0 0 0 1px rgba(255, 255, 255, 0.06);
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      padding: 12px;
      font-family: var(--font-sans);
      font-size: 13px;
      line-height: 1.45;
      color: var(--color-text-primary);
      background: var(--color-bg-body);
      font-variant-numeric: tabular-nums;
    }

    .stack {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }

    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .topbar-title {
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.02em;
      color: var(--color-text-secondary);
      text-transform: uppercase;
    }

    .btn-ghost {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 32px;
      padding: 0 10px;
      border-radius: var(--radius-element);
      border: 1px solid var(--color-border);
      background: transparent;
      color: var(--color-text-primary);
      font-family: var(--font-sans);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: background var(--motion-fast);
    }

    .btn-ghost:hover {
      background: var(--color-overlay-hover);
    }

    .card {
      background: var(--color-bg-card);
      border: 1px solid var(--color-border);
      border-radius: var(--radius-container);
      box-shadow: var(--bezel-rim);
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .card-title {
      margin: 0;
      font-size: 13px;
      font-weight: 600;
      color: var(--color-text-primary);
    }

    .pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: var(--radius-full);
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--color-border);
      color: var(--color-text-secondary);
    }

    .pill-status {
      color: var(--vscode-charts-green, #64af4c);
      border-color: rgba(100, 175, 76, 0.35);
      background: rgba(100, 175, 76, 0.12);
    }

    .goal-row {
      display: flex;
      align-items: center;
      gap: 14px;
    }

    .ring-box {
      position: relative;
      width: 98px;
      height: 98px;
      flex-shrink: 0;
    }

    .ring-center {
      position: absolute;
      inset: 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
    }

    .ring-pct {
      font-family: var(--font-mono);
      font-size: 18px;
      font-weight: 700;
      line-height: 1.1;
    }

    .ring-sub {
      font-size: 10px;
      color: var(--color-text-secondary);
    }

    .goal-meta {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
    }

    .goal-numbers {
      font-family: var(--font-mono);
      font-size: 15px;
      font-weight: 700;
    }

    .goal-numbers span {
      font-size: 12px;
      font-weight: 500;
      color: var(--color-text-secondary);
    }

    .goal-msg {
      margin: 0;
      font-size: 12px;
      color: var(--color-text-secondary);
    }

    .summary-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }

    .metric-box {
      padding: 10px;
      border-radius: var(--radius-inner);
      border: 1px solid var(--color-border);
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .metric-label {
      font-size: 11px;
      color: var(--color-text-secondary);
    }

    .metric-val {
      font-family: var(--font-mono);
      font-size: 15px;
      font-weight: 700;
    }

    .graph-wrap {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .arch-node {
      cursor: pointer;
    }

    .node-label {
      fill: var(--color-text-primary);
      font-size: 9.5px;
      font-family: var(--font-mono);
      pointer-events: none;
    }

    .arch-inspector {
      font-size: 11px;
      font-family: var(--font-mono);
      color: var(--color-text-secondary);
      padding: 6px 8px;
      border-radius: var(--radius-inner);
      border: 1px solid var(--color-border);
      min-height: 30px;
    }

    .legend-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      font-size: 11px;
      color: var(--color-text-secondary);
    }

    .legend-item {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }

    .legend-item i {
      width: 8px;
      height: 8px;
      border-radius: var(--radius-full);
      display: inline-block;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }

    th {
      text-align: left;
      font-size: 11px;
      font-weight: 600;
      color: var(--color-text-secondary);
      padding: 4px 4px 6px;
      border-bottom: 1px solid var(--color-border);
    }

    td {
      padding: 6px 4px;
      border-bottom: 1px solid var(--color-border);
    }

    tr:last-child td {
      border-bottom: none;
    }

    .num {
      text-align: right;
      font-family: var(--font-mono);
    }

    .strong {
      font-weight: 600;
    }

    .muted-cell, .empty-state {
      color: var(--color-text-secondary);
      font-size: 12px;
      padding: 8px 0;
    }

    .bar-val {
      fill: var(--color-text-secondary);
      font-family: var(--font-mono);
      font-size: 9px;
    }

    .bar-day {
      fill: var(--color-text-secondary);
      font-size: 10px;
    }

    .heatmap-grid {
      display: grid;
      grid-template-columns: repeat(7, 1fr);
      gap: 5px;
    }

    .heat-cell {
      aspect-ratio: 1 / 1;
      border-radius: 4px;
      border: 1px solid var(--color-border);
      background: rgba(128, 128, 128, 0.08);
    }

    .heat-cell.lvl-1 { background: rgba(109, 156, 254, 0.28); }
    .heat-cell.lvl-2 { background: rgba(109, 156, 254, 0.55); }
    .heat-cell.lvl-3 { background: rgba(100, 175, 76, 0.62); }
    .heat-cell.lvl-4 { background: var(--vscode-charts-green, #64af4c); }

    .privacy-foot {
      font-size: 11px;
      color: var(--color-text-secondary);
      text-align: center;
      padding: 2px 0 6px;
    }

    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; }
    }
  </style>
</head>
<body>
  <div class="stack">
    <div class="topbar">
      <span class="topbar-title">Local Usage &amp; Architecture</span>
      <button id="refresh-btn" class="btn-ghost" type="button" title="Refresh local logs and workspace graph">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          <polyline points="21 3 21 9 15 9" />
        </svg>
        Refresh
      </button>
    </div>

    <!-- 1. Daily Progress Card -->
    <section class="card" aria-label="Daily Progress">
      <div class="card-header">
        <h2 class="card-title">Daily Goal Progress</h2>
        <span class="pill pill-status">${escapeHtml(tier.emoji)} ${escapeHtml(tier.badge)}</span>
      </div>
      <div class="goal-row">
        <div class="ring-box">
          <svg viewBox="0 0 100 100" width="98" height="98" aria-hidden="true">
            <circle cx="50" cy="50" r="${ringR}" fill="none" stroke="var(--color-border)" stroke-width="8" />
            <circle
              cx="50"
              cy="50"
              r="${ringR}"
              fill="none"
              stroke="${ringStroke}"
              stroke-width="8"
              stroke-linecap="round"
              stroke-dasharray="${circumference.toFixed(2)}"
              stroke-dashoffset="${dashOffset.toFixed(2)}"
              transform="rotate(-90 50 50)"
            />
          </svg>
          <div class="ring-center">
            <span class="ring-pct">${rawPct}%</span>
            <span class="ring-sub">of goal</span>
          </div>
        </div>
        <div class="goal-meta">
          <div class="goal-numbers">
            ${summary.today.total.toLocaleString()} <span>/ ${dailyGoal.toLocaleString()}</span>
          </div>
          <p class="goal-msg">${escapeHtml(tier.message)}</p>
          ${
            arch
              ? `<span class="pill">${escapeHtml(arch.projectName)}: ${formatCompactTokens(summary.activeProjectTokensToday)} today</span>`
              : ''
          }
        </div>
      </div>
    </section>

    <!-- 2. Project Architecture Graph Card -->
    <section class="card" aria-label="Project Architecture Graph">
      <div class="card-header">
        <h2 class="card-title">Architecture &amp; Attribution</h2>
        <span class="pill">${escapeHtml(arch ? arch.source : 'No Workspace')}</span>
      </div>
      ${
        arch
          ? `<div class="summary-grid">
              <div class="metric-box">
                <span class="metric-label">Modules (${arch.totalFiles} files)</span>
                <span class="metric-val">${arch.totalModules}</span>
              </div>
              <div class="metric-box">
                <span class="metric-label">Dependency Links</span>
                <span class="metric-val">${arch.totalEdges}</span>
              </div>
            </div>`
          : ''
      }
      ${buildRadialArchitectureSvg(arch, summary.activeProjectModuleTokens)}
    </section>

    <!-- 3. Daily Session Brief Card -->
    <section class="card" aria-label="Daily Session Brief">
      <div class="card-header">
        <h2 class="card-title">Daily Session Brief</h2>
        <span class="pill">${escapeHtml(sessionRange)}</span>
      </div>
      <table>
        <thead>
          <tr>
            <th>AI Tool</th>
            <th class="num">Input</th>
            <th class="num">Output</th>
            <th class="num">Total</th>
          </tr>
        </thead>
        <tbody>
          ${providerRows}
        </tbody>
      </table>
    </section>

    <!-- 4. 7-Day & 30-Day Summary Grid + 7-Day Bar Chart + 28-Day Heatmap -->
    <section class="card" aria-label="Historical Trends">
      <div class="card-header">
        <h2 class="card-title">7-Day &amp; 30-Day Momentum</h2>
        <span class="pill">Local History</span>
      </div>
      <div class="summary-grid">
        <div class="metric-box">
          <span class="metric-label">Week (7d)</span>
          <span class="metric-val">${formatCompactTokens(summary.weekTotal)}</span>
        </div>
        <div class="metric-box">
          <span class="metric-label">Month (30d)</span>
          <span class="metric-val">${formatCompactTokens(summary.monthTotal)}</span>
        </div>
      </div>
      ${build7DayChartSvg(summary, dailyGoal)}
      <div class="card-header" style="margin-top:4px;">
        <span class="metric-label">28-Day Consistency Heatmap</span>
        <span class="metric-label">Goal: ${formatCompactTokens(dailyGoal)}/d</span>
      </div>
      ${build28DayHeatmapHtml(summary, dailyGoal)}
    </section>

    <div class="privacy-foot">100% Local • Zero Network • Read-Only Byte-Offset Cursors</div>
  </div>

  <script>
    (function () {
      const vscode = acquireVsCodeApi();
      const refreshBtn = document.getElementById('refresh-btn');
      if (refreshBtn) {
        refreshBtn.addEventListener('click', () => {
          vscode.postMessage({ type: 'refresh' });
        });
      }
      const inspector = document.getElementById('arch-tooltip');
      const nodes = document.querySelectorAll('.arch-node');
      nodes.forEach((node) => {
        const show = () => {
          const tip = node.getAttribute('data-tip');
          if (inspector && tip) {
            inspector.textContent = tip;
          }
        };
        node.addEventListener('mouseenter', show);
        node.addEventListener('focus', show);
      });
    })();
  </script>
</body>
</html>`;
}
