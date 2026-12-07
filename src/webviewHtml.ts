import { ArchitectureReport } from './projectAnalyzer';
import { ScanSummary } from './logScanner';

export interface MotivationalTier {
  badge: string;
  headline: string;
  message: string;
  emoji: string;
}

export interface DashboardState {
  summary: ScanSummary;
  arch: ArchitectureReport | undefined;
  goal: number;
  goalIsAuto: boolean;
  claudeLimit: number; // 0 = use peak block
}

export function getMotivationalTier(pct: number): MotivationalTier {
  if (pct >= 100) {
    return { emoji: '🏆', badge: 'Goal reached', headline: '🏆 Goal Reached!', message: 'You reached your daily goal.' };
  }
  if (pct >= 75) {
    return { emoji: '🔥', badge: 'Almost there', headline: '🔥 Almost There', message: 'Strong momentum. Almost at 100%.' };
  }
  if (pct >= 40) {
    return { emoji: '⚡', badge: 'In the zone', headline: '⚡ In the Zone', message: 'Steady deep work. Keep going.' };
  }
  return { emoji: '🌱', badge: 'Fresh start', headline: '🌱 Fresh Start', message: 'Ready when you are.' };
}

export function formatCompactTokens(count: number): string {
  if (count >= 1_000_000_000) {
    const v = count / 1_000_000_000;
    return `${v >= 10 ? v.toFixed(1) : v.toFixed(2).replace(/\.?0+$/, '')}B`;
  }
  if (count >= 1_000_000) {
    const v = count / 1_000_000;
    return `${v >= 10 ? v.toFixed(1) : v.toFixed(2).replace(/\.?0+$/, '')}M`;
  }
  if (count >= 1_000) {
    const v = count / 1_000;
    return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')}k`;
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

function build7DayChartSvg(summary: ScanSummary, goal: number): string {
  const width = 300;
  const height = 112;
  const bottom = 88;
  const maxVal = Math.max(goal, ...summary.last7Days.map((d) => d.total), 1);
  const slot = width / 7;
  const barW = 22;
  const goalY = bottom - Math.min(72, (goal / maxVal) * 72);
  const bars = summary.last7Days
    .map((pt, i) => {
      const h = pt.total > 0 ? Math.max(4, Math.round((pt.total / maxVal) * 72)) : 2;
      const x = Math.round(i * slot + (slot - barW) / 2);
      const y = bottom - h;
      const hit = pt.total >= goal;
      const fill = hit ? 'var(--c-green)' : 'var(--c-blue)';
      return `<g><title>${escapeHtml(pt.date)}: ${pt.total.toLocaleString()} tokens</title>
        <rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="4" fill="${fill}" fill-opacity="${pt.total > 0 ? 0.9 : 0.2}"/>
        <text x="${x + barW / 2}" y="${Math.max(11, y - 4)}" text-anchor="middle" class="bar-val">${pt.total > 0 ? formatCompactTokens(pt.total) : ''}</text>
        <text x="${x + barW / 2}" y="104" text-anchor="middle" class="bar-day">${escapeHtml(pt.shortLabel)}</text></g>`;
    })
    .join('');
  return `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Tokens per day, last 7 days">
    <line x1="8" y1="${goalY.toFixed(1)}" x2="${width - 8}" y2="${goalY.toFixed(1)}" stroke="var(--c-green)" stroke-opacity="0.4" stroke-dasharray="3 3"/>
    ${bars}</svg>`;
}

/** Stable signature of everything rendered, so the view is only rebuilt when data actually changes. */
export function dashboardSignature(state: DashboardState): string {
  return JSON.stringify([state.summary, state.arch, state.goal, state.goalIsAuto, state.claudeLimit]);
}

const ICON_REFRESH =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';
const ICON_LEFT =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>';
const ICON_RIGHT =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>';

export function buildDashboardWebviewHtml(state: DashboardState): string {
  const { summary, arch, goal, goalIsAuto } = state;
  const rawPct = goal > 0 ? Math.round((summary.today.total / goal) * 100) : 0;
  const tier = getMotivationalTier(rawPct);
  const ringR = 34;
  const circ = 2 * Math.PI * ringR;
  const dashOffset = circ * (1 - Math.min(100, rawPct) / 100);

  const providers = Object.entries(summary.today.providers).sort((a, b) => b[1].total - a[1].total);
  const providerRows =
    providers.length > 0
      ? providers
          .map(
            ([name, s]) => `<tr><td>${escapeHtml(name)}</td><td class="num">${formatCompactTokens(s.input)}</td>
              <td class="num">${formatCompactTokens(s.output)}</td><td class="num strong">${formatCompactTokens(s.total)}</td></tr>`
          )
          .join('')
      : '<tr><td colspan="4" class="muted">No AI CLI activity yet today.</td></tr>';
  const sessionRange =
    summary.today.firstUsed && summary.today.lastUsed
      ? `${summary.today.firstUsed} → ${summary.today.lastUsed}`
      : 'No session yet';

  const payload = {
    now: Date.now(),
    todayDate: summary.todayDate,
    goal,
    days: summary.days,
    earliestDate: summary.earliestDate ?? summary.todayDate,
    rateLimits: summary.rateLimits,
    claude: summary.claude ?? null,
    claudeLimit: state.claudeLimit,
    arch: arch
      ? {
          projectName: arch.projectName,
          source: arch.source,
          totalFiles: arch.totalFiles,
          totalModules: arch.totalModules,
          totalEdges: arch.totalEdges,
          modules: arch.modules,
          edges: arch.edges,
        }
      : null,
    moduleTokens: summary.activeProjectModuleTokens,
  };
  const payloadJson = JSON.stringify(payload).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<title>AI Token Pulse</title>
<style>
  :root {
    color-scheme: light dark;
    --font-sans: 'Figtree', var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    --font-mono: ui-monospace, "SF Mono", "JetBrains Mono", var(--vscode-editor-font-family, monospace);
    --r-inner: 6px; --r-el: 10px; --r-card: 12px; --r-full: 9999px;
    --fast: 125ms cubic-bezier(0.2, 0, 0, 1);
    --bg: var(--vscode-sideBar-background, #1b1b1b);
    --card: var(--vscode-sideBarSectionHeader-background, rgba(128,128,128,0.06));
    --fg: var(--vscode-foreground, #f1f1f1);
    --fg2: var(--vscode-descriptionForeground, #9e9e9e);
    --border: var(--vscode-widget-border, rgba(128,128,128,0.2));
    --hover: var(--vscode-list-hoverBackground, rgba(128,128,128,0.12));
    --focus: var(--vscode-focusBorder, #6d9cfe);
    --c-green: var(--vscode-charts-green, #64af4c);
    --c-blue: var(--vscode-charts-blue, #6d9cfe);
    --c-orange: var(--vscode-charts-orange, #e69f28);
    --c-purple: var(--vscode-charts-purple, #b180d7);
    --c-red: var(--vscode-charts-red, #ff705d);
    --c-yellow: var(--vscode-charts-yellow, #ffce2f);
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 12px; font-family: var(--font-sans); font-size: 13px; line-height: 1.45; color: var(--fg); background: var(--bg); font-variant-numeric: tabular-nums; }
  button { font-family: inherit; color: inherit; }
  :focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }
  .stack { display: flex; flex-direction: column; gap: 12px; }
  .row-between { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .topbar-title { font-size: 11px; font-weight: 600; letter-spacing: 0.04em; color: var(--fg2); text-transform: uppercase; }
  .btn { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border-radius: var(--r-el); border: 1px solid var(--border); background: transparent; font-size: 12px; font-weight: 600; cursor: pointer; transition: background var(--fast); }
  .btn:hover { background: var(--hover); }
  .icon-btn { width: 28px; padding: 0; justify-content: center; }
  .icon-btn:disabled { opacity: 0.35; cursor: default; background: transparent; }
  .link { background: none; border: none; padding: 0; color: var(--vscode-textLink-foreground, var(--c-blue)); cursor: pointer; font-size: 12px; font-weight: 600; }
  .link:hover { text-decoration: underline; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--r-card); padding: 14px; display: flex; flex-direction: column; gap: 10px; }
  .card-title { margin: 0; font-size: 13px; font-weight: 600; }
  .sub { margin: 4px 0 0; font-size: 11px; font-weight: 600; letter-spacing: 0.03em; text-transform: uppercase; color: var(--fg2); }
  .pill { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: var(--r-full); font-size: 11px; font-weight: 600; border: 1px solid var(--border); color: var(--fg2); white-space: nowrap; }
  .muted { color: var(--fg2); }
  .small { font-size: 11px; }
  .mono { font-family: var(--font-mono); }
  .strong { font-weight: 600; }
  .empty { color: var(--fg2); font-size: 12px; padding: 4px 0; }

  /* Limits */
  .limit-group { display: flex; flex-direction: column; gap: 8px; }
  .limit-group + .limit-group { border-top: 1px solid var(--border); padding-top: 10px; }
  .lg-title { font-weight: 600; }
  .limit-row { display: flex; flex-direction: column; gap: 4px; }
  .limit-pct { font-family: var(--font-mono); font-weight: 700; font-size: 14px; }
  .bar { height: 6px; border-radius: var(--r-full); background: rgba(128,128,128,0.18); overflow: hidden; }
  .bar i { display: block; height: 100%; border-radius: var(--r-full); background: var(--c-blue); transition: width 300ms; }
  .bar i.warn { background: var(--c-yellow); }
  .bar i.crit { background: var(--c-red); }

  /* Today */
  .goal-row { display: flex; align-items: center; gap: 14px; }
  .ring-box { position: relative; width: 80px; height: 80px; flex-shrink: 0; }
  .ring-center { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; }
  .ring-pct { font-family: var(--font-mono); font-size: 16px; font-weight: 700; }
  .goal-numbers { font-family: var(--font-mono); font-size: 15px; font-weight: 700; }
  .goal-numbers span { font-size: 12px; font-weight: 500; color: var(--fg2); }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th { text-align: left; font-size: 11px; font-weight: 600; color: var(--fg2); padding: 4px 4px 6px; border-bottom: 1px solid var(--border); }
  td { padding: 5px 4px; border-bottom: 1px solid var(--border); }
  tr:last-child td { border-bottom: none; }
  .num { text-align: right; font-family: var(--font-mono); }
  th.num { font-family: var(--font-sans); }

  /* Trends */
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .grid3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; }
  .metric { padding: 8px 10px; border-radius: var(--r-inner); border: 1px solid var(--border); display: flex; flex-direction: column; }
  .metric-label { font-size: 11px; color: var(--fg2); }
  .metric-val { font-family: var(--font-mono); font-size: 15px; font-weight: 700; }
  .bar-val { fill: var(--fg2); font-family: var(--font-mono); font-size: 9px; }
  .bar-day { fill: var(--fg2); font-size: 10px; }

  /* Calendar */
  .cal-nav { display: flex; align-items: center; gap: 6px; }
  .cal-label { min-width: 104px; text-align: center; font-weight: 600; font-size: 12px; }
  .cal-grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; }
  .cal-wd { text-align: center; font-size: 10px; color: var(--fg2); padding-bottom: 2px; }
  .cal-cell { aspect-ratio: 1 / 1; border-radius: var(--r-inner); border: 1px solid var(--border); background: rgba(128,128,128,0.06); font-size: 11px; font-family: var(--font-mono); cursor: pointer; padding: 0; transition: transform var(--fast); }
  .cal-cell:hover:not(:disabled) { border-color: var(--fg2); }
  .cal-cell.l1 { background: color-mix(in srgb, var(--c-blue) 22%, transparent); }
  .cal-cell.l2 { background: color-mix(in srgb, var(--c-blue) 45%, transparent); }
  .cal-cell.l3 { background: color-mix(in srgb, var(--c-blue) 75%, transparent); color: #fff; }
  .cal-cell.l4 { background: var(--c-green); color: #fff; }
  .cal-cell.future { opacity: 0.3; cursor: default; }
  .cal-cell.today { border: 1.5px solid var(--fg); }
  .cal-cell.sel { outline: 2px solid var(--focus); outline-offset: 1px; }
  .hover-line { font-size: 11px; color: var(--fg2); min-height: 16px; font-family: var(--font-mono); }
  .legend { display: flex; align-items: center; gap: 4px; font-size: 10px; color: var(--fg2); flex-wrap: wrap; }
  .legend i { width: 10px; height: 10px; border-radius: 3px; display: inline-block; border: 1px solid var(--border); }
  .day-detail { border: 1px solid var(--border); border-radius: var(--r-inner); padding: 10px; display: flex; flex-direction: column; gap: 6px; }

  /* Codebase map */
  .mod-row { display: grid; grid-template-columns: minmax(60px, 1fr) 2fr auto; align-items: center; gap: 8px; width: 100%; padding: 3px 4px; border: none; background: transparent; border-radius: var(--r-inner); cursor: pointer; text-align: left; font-size: 12px; }
  .mod-row:hover { background: var(--hover); }
  .mod-row .name { font-family: var(--font-mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dep-svg { display: block; width: 100%; }
  .dep-svg .row-label { fill: var(--fg2); font-size: 8.5px; font-weight: 600; letter-spacing: 0.06em; }
  .dep-svg .edge { fill: none; stroke: var(--fg2); stroke-opacity: 0.35; transition: opacity var(--fast); }
  .dep-svg .dep-node { cursor: pointer; transition: opacity var(--fast); }
  .dep-svg .dep-node rect { stroke-width: 1.5; }
  .dep-svg .dep-node text { fill: var(--fg); font-family: var(--font-mono); font-size: 10px; pointer-events: none; }
  .dep-svg .role-Hub rect { stroke: var(--c-orange); fill: color-mix(in srgb, var(--c-orange) 16%, transparent); }
  .dep-svg .role-Entry rect { stroke: var(--c-green); fill: color-mix(in srgb, var(--c-green) 16%, transparent); }
  .dep-svg .role-Bridge rect { stroke: var(--c-purple); fill: color-mix(in srgb, var(--c-purple) 16%, transparent); }
  .dep-svg .role-Leaf rect { stroke: var(--c-blue); fill: color-mix(in srgb, var(--c-blue) 16%, transparent); }
  .dep-svg.has-sel .edge { opacity: 0.07; }
  .dep-svg.has-sel .edge.out { opacity: 1; stroke: var(--c-blue); stroke-opacity: 1; }
  .dep-svg.has-sel .edge.in { opacity: 1; stroke: var(--c-orange); stroke-opacity: 1; }
  .dep-svg.has-sel .dep-node { opacity: 0.3; }
  .dep-svg.has-sel .dep-node.sel, .dep-svg.has-sel .dep-node.rel { opacity: 1; }
  .dep-svg .dep-node.sel rect { stroke-width: 2.5; }
  .inspector { border: 1px solid var(--border); border-radius: var(--r-inner); padding: 10px; font-size: 12px; display: flex; flex-direction: column; gap: 4px; }
  .k-out { color: var(--c-blue); font-weight: 600; }
  .k-in { color: var(--c-orange); font-weight: 600; }
  .roles { display: grid; grid-template-columns: auto 1fr; gap: 2px 8px; font-size: 11px; color: var(--fg2); }
  .dot { width: 8px; height: 8px; border-radius: var(--r-full); display: inline-block; margin-right: 4px; }
  .foot { font-size: 11px; color: var(--fg2); text-align: center; padding: 2px 0 6px; }
  @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
</style>
</head>
<body>
<div class="stack">
  <div class="row-between">
    <span class="topbar-title">AI Token Pulse</span>
    <button class="btn" data-cmd="refresh" title="Re-read local logs">${ICON_REFRESH}Refresh</button>
  </div>

  <section class="card" aria-label="Usage limits">
    <div class="row-between"><h2 class="card-title">Usage limits</h2><span class="pill" id="limits-age">Live</span></div>
    <div id="limits"></div>
  </section>

  <section class="card" aria-label="Today">
    <div class="row-between"><h2 class="card-title">Today</h2><span class="pill">${escapeHtml(tier.emoji)} ${escapeHtml(tier.badge)}</span></div>
    <div class="goal-row">
      <div class="ring-box">
        <svg viewBox="0 0 80 80" width="80" height="80" aria-hidden="true">
          <circle cx="40" cy="40" r="${ringR}" fill="none" stroke="var(--border)" stroke-width="7"/>
          <circle cx="40" cy="40" r="${ringR}" fill="none" stroke="${rawPct >= 100 ? 'var(--c-green)' : 'var(--c-blue)'}" stroke-width="7" stroke-linecap="round"
            stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}" transform="rotate(-90 40 40)"/>
        </svg>
        <div class="ring-center"><span class="ring-pct">${rawPct}%</span></div>
      </div>
      <div class="stack" style="gap:4px">
        <div class="goal-numbers">${formatCompactTokens(summary.today.total)} <span>/ ${formatCompactTokens(goal)} goal</span></div>
        <div class="small muted">Goal ${goalIsAuto ? 'set automatically from your last 30 days' : 'set by you'} · <button class="link" data-cmd="setGoal">Change</button></div>
        <div class="small muted">${escapeHtml(sessionRange)}${arch ? ` · ${escapeHtml(arch.projectName)}: ${formatCompactTokens(summary.activeProjectTokensToday)}` : ''}</div>
      </div>
    </div>
    <table>
      <thead><tr><th>Tool</th><th class="num">Input</th><th class="num">Output</th><th class="num">Total</th></tr></thead>
      <tbody>${providerRows}</tbody>
    </table>
  </section>

  <section class="card" aria-label="Calendar">
    <div class="row-between">
      <h2 class="card-title">History</h2>
      <div class="cal-nav">
        <button class="btn icon-btn" id="cal-prev" aria-label="Previous month">${ICON_LEFT}</button>
        <span class="cal-label" id="cal-label"></span>
        <button class="btn icon-btn" id="cal-next" aria-label="Next month">${ICON_RIGHT}</button>
      </div>
    </div>
    <div class="grid3">
      <div class="metric"><span class="metric-label">Month total</span><span class="metric-val" id="cal-sum">0</span></div>
      <div class="metric"><span class="metric-label">Active days</span><span class="metric-val" id="cal-active">0</span></div>
      <div class="metric"><span class="metric-label">Goal days</span><span class="metric-val" id="cal-hits">0</span></div>
    </div>
    <div class="cal-grid" id="cal-grid"></div>
    <div class="hover-line" id="cal-hover">Hover or click a day for details</div>
    <div class="legend">Less <i></i><i style="background:color-mix(in srgb, var(--c-blue) 22%, transparent)"></i><i style="background:color-mix(in srgb, var(--c-blue) 45%, transparent)"></i><i style="background:color-mix(in srgb, var(--c-blue) 75%, transparent)"></i> More · <i style="background:var(--c-green)"></i> goal reached</div>
    <div id="cal-detail"></div>
  </section>

  <section class="card" aria-label="Trends">
    <div class="row-between"><h2 class="card-title">Last 7 days</h2><span class="pill">goal line ${formatCompactTokens(goal)}</span></div>
    <div class="grid2">
      <div class="metric"><span class="metric-label">Week (7d)</span><span class="metric-val">${formatCompactTokens(summary.weekTotal)}</span></div>
      <div class="metric"><span class="metric-label">Month (30d)</span><span class="metric-val">${formatCompactTokens(summary.monthTotal)}</span></div>
    </div>
    ${build7DayChartSvg(summary, goal)}
  </section>

  <section class="card" aria-label="Codebase map">
    <div class="row-between"><h2 class="card-title">Codebase map</h2><span class="pill">${escapeHtml(arch ? arch.source : 'No folder open')}</span></div>
    <div id="arch"></div>
  </section>

  <div class="foot">100% local · no network · reads logs read-only</div>
</div>

<script type="application/json" id="state">${payloadJson}</script>
<script>
(function () {
  var vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage: function () {}, getState: function () { return {}; }, setState: function () {} };
  var D = JSON.parse(document.getElementById('state').textContent);
  var ui = vscode.getState() || {};
  function $(id) { return document.getElementById(id); }
  function save() { vscode.setState(ui); }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmt(n) {
    if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 1 : 2).replace(/\\.?0+$/, '') + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 1 : 2).replace(/\\.?0+$/, '') + 'M';
    if (n >= 1e3) return (n >= 1e5 ? Math.round(n / 1e3) : (n / 1e3).toFixed(1).replace(/\\.0$/, '')) + 'k';
    return String(n);
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function dur(ms) {
    if (ms <= 0) return 'now';
    var m = Math.round(ms / 60000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + mm + 'm';
    return mm + 'm';
  }
  function clock(ms) { var d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function wday(ms) { return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(ms).getDay()]; }
  function parseKey(k) { var p = k.split('-').map(Number); return new Date(p[0], p[1] - 1, p[2]); }

  document.querySelectorAll('[data-cmd]').forEach(function (el) {
    el.addEventListener('click', function () { vscode.postMessage({ type: el.getAttribute('data-cmd') }); });
  });

  /* ---------------- Limits ---------------- */
  function windowLabel(min) {
    if (min === 300) return '5-hour limit';
    if (min === 10080) return 'Weekly limit';
    if (min >= 1440) return Math.round(min / 1440) + '-day limit';
    if (min >= 60) return Math.round(min / 60) + '-hour limit';
    return min ? min + '-minute limit' : 'Limit';
  }
  function limitRow(label, pct, valueText, sub) {
    var p = Math.max(0, Math.min(100, pct));
    var cls = p >= 90 ? 'crit' : p >= 70 ? 'warn' : '';
    return '<div class="limit-row"><div class="row-between"><span>' + esc(label) + '</span><span class="limit-pct">' + esc(valueText) + '</span></div>' +
      '<div class="bar"><i class="' + cls + '" style="width:' + p.toFixed(1) + '%"></i></div>' +
      (sub ? '<div class="small muted">' + esc(sub) + '</div>' : '') + '</div>';
  }
  function renderLimits() {
    var now = Date.now(), html = '';
    (D.rateLimits || []).forEach(function (s) {
      html += '<div class="limit-group"><div class="row-between"><span class="lg-title">' + esc(s.provider) + '</span>' +
        (s.planType ? '<span class="pill">' + esc(s.planType) + '</span>' : '') + '</div>';
      [s.primary, s.secondary].forEach(function (w) {
        if (!w) return;
        var expired = w.resetsAt && w.resetsAt <= now;
        var pct = expired ? 0 : w.usedPercent;
        var sub = '';
        if (w.resetsAt) {
          sub = expired ? 'Window has reset' : 'Resets in ' + dur(w.resetsAt - now) + ' · ' + (w.resetsAt - now > 86400000 ? wday(w.resetsAt) + ' ' : '') + clock(w.resetsAt);
        }
        html += limitRow(windowLabel(w.windowMinutes), pct, Math.round(pct) + '%', sub);
      });
      var age = now - s.capturedAt;
      html += '<div class="small muted">From your latest Codex session · ' + (age < 60000 ? 'just now' : dur(age) + ' ago') + '</div></div>';
    });
    var c = D.claude;
    if (c) {
      html += '<div class="limit-group"><div class="row-between"><span class="lg-title">Claude Code</span><span class="pill">estimated</span></div>';
      var active = c.active && c.endMs > now;
      var limit = D.claudeLimit > 0 ? D.claudeLimit : c.peakTokens;
      if (active) {
        var pct = limit > 0 ? (c.tokens / limit) * 100 : 0;
        var basis = D.claudeLimit > 0 ? 'of your limit' : 'of your busiest 5h block';
        html += limitRow('Current 5-hour block', pct, fmt(c.tokens), Math.round(pct) + '% ' + basis + ' · resets in ' + dur(c.endMs - now) + ' · ' + clock(c.endMs));
      } else {
        html += '<div class="small muted">No active 5-hour block. Your next prompt starts a new one.</div>';
      }
      html += '<div class="row-between small"><span class="muted">Last 7 days</span><span class="mono strong">' + fmt(c.weekTokens) + '</span></div>';
      html += '<div class="small muted">Claude does not save its limits on disk, so this is worked out from your own token history.</div></div>';
    }
    if (!html) {
      html = '<div class="empty">No limit data yet. Codex CLI saves your 5-hour and weekly limits in its session logs after your first prompt. Claude Code 5-hour blocks show up once you use it.</div>';
    }
    $('limits').innerHTML = html;
  }

  /* ---------------- Calendar ---------------- */
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var todayDate = parseKey(D.todayDate);
  var earliest = parseKey(D.earliestDate);
  if (ui.vy === undefined) { ui.vy = todayDate.getFullYear(); ui.vm = todayDate.getMonth(); }
  if (!ui.sel) ui.sel = D.todayDate;
  function key(y, m, d) { return y + '-' + pad(m + 1) + '-' + pad(d); }
  function lvl(t) { if (!t) return 0; var r = t / D.goal; if (r >= 1) return 4; if (r >= 0.5) return 3; if (r >= 0.2) return 2; return 1; }
  function dayLabel(k) {
    var day = D.days[k], t = day ? day.total : 0;
    var txt = parseKey(k).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    return txt + ' · ' + (t ? fmt(t) + ' tokens · ' + Math.round((t / D.goal) * 100) + '% of goal' : 'no usage');
  }
  function renderCal() {
    var vy = ui.vy, vm = ui.vm;
    $('cal-label').textContent = MONTHS[vm] + ' ' + vy;
    var first = new Date(vy, vm, 1), n = new Date(vy, vm + 1, 0).getDate(), off = (first.getDay() + 6) % 7;
    var html = '';
    ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].forEach(function (w) { html += '<div class="cal-wd">' + w.charAt(0) + '</div>'; });
    for (var i = 0; i < off; i++) html += '<div></div>';
    var sum = 0, active = 0, hits = 0;
    for (var d = 1; d <= n; d++) {
      var k = key(vy, vm, d), day = D.days[k], t = day ? day.total : 0, future = k > D.todayDate;
      if (t > 0) { sum += t; active++; if (t >= D.goal) hits++; }
      var cls = 'cal-cell ' + (future ? 'future' : 'l' + lvl(t)) + (k === D.todayDate ? ' today' : '') + (k === ui.sel ? ' sel' : '');
      html += '<button class="' + cls + '" data-date="' + k + '"' + (future ? ' disabled' : '') + ' title="' + esc(dayLabel(k)) + '" aria-label="' + esc(dayLabel(k)) + '">' + d + '</button>';
    }
    $('cal-grid').innerHTML = html;
    $('cal-sum').textContent = fmt(sum);
    $('cal-active').textContent = String(active);
    $('cal-hits').textContent = String(hits);
    $('cal-prev').disabled = vy < earliest.getFullYear() || (vy === earliest.getFullYear() && vm <= earliest.getMonth());
    $('cal-next').disabled = vy > todayDate.getFullYear() || (vy === todayDate.getFullYear() && vm >= todayDate.getMonth());
  }
  function renderDay() {
    var k = ui.sel, day = D.days[k];
    var title = parseKey(k).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
    var html = '<div class="day-detail"><div class="row-between"><span class="strong">' + esc(title) + '</span><span class="pill">' +
      (day && day.firstUsed ? esc(day.firstUsed + ' → ' + day.lastUsed) : 'No activity') + '</span></div>';
    if (day && day.total) {
      html += '<div class="row-between small"><span class="muted">Total</span><span class="mono strong">' + day.total.toLocaleString() + ' (' + Math.round((day.total / D.goal) * 100) + '% of goal)</span></div>';
      html += '<table><thead><tr><th>Tool</th><th class="num">Input</th><th class="num">Output</th><th class="num">Total</th></tr></thead><tbody>';
      Object.keys(day.providers).sort(function (a, b) { return day.providers[b].total - day.providers[a].total; }).forEach(function (p) {
        var s = day.providers[p];
        html += '<tr><td>' + esc(p) + '</td><td class="num">' + fmt(s.input) + '</td><td class="num">' + fmt(s.output) + '</td><td class="num strong">' + fmt(s.total) + '</td></tr>';
      });
      html += '</tbody></table>';
    }
    $('cal-detail').innerHTML = html + '</div>';
  }
  $('cal-grid').addEventListener('mouseover', function (e) {
    var c = e.target.closest ? e.target.closest('.cal-cell') : null;
    if (c) $('cal-hover').textContent = dayLabel(c.getAttribute('data-date'));
  });
  $('cal-grid').addEventListener('click', function (e) {
    var c = e.target.closest ? e.target.closest('.cal-cell') : null;
    if (!c || c.disabled) return;
    ui.sel = c.getAttribute('data-date'); save(); renderCal(); renderDay();
  });
  $('cal-prev').addEventListener('click', function () { ui.vm--; if (ui.vm < 0) { ui.vm = 11; ui.vy--; } save(); renderCal(); });
  $('cal-next').addEventListener('click', function () { ui.vm++; if (ui.vm > 11) { ui.vm = 0; ui.vy++; } save(); renderCal(); });

  /* ---------------- Codebase map ---------------- */
  var ROLE_TEXT = {
    Hub: 'Shared core. Many modules import it, so changes here ripple out.',
    Entry: 'Starting point. It imports others, but nothing imports it.',
    Bridge: 'Connector. It imports others and is imported too.',
    Leaf: 'Stand-alone or end of a chain.'
  };
  var ROLE_COLOR = { Hub: 'var(--c-orange)', Entry: 'var(--c-green)', Bridge: 'var(--c-purple)', Leaf: 'var(--c-blue)' };
  function renderArch() {
    var A = D.arch, host = $('arch');
    if (!A || !A.modules.length) { host.innerHTML = '<div class="empty">Open a folder with source code to map its modules.</div>'; return; }
    var mt = D.moduleTokens || {};
    var html = '<div class="grid3"><div class="metric"><span class="metric-label">Modules</span><span class="metric-val">' + A.totalModules + '</span></div>' +
      '<div class="metric"><span class="metric-label">Files</span><span class="metric-val">' + A.totalFiles + '</span></div>' +
      '<div class="metric"><span class="metric-label">Imports</span><span class="metric-val">' + A.totalEdges + '</span></div></div>';

    html += '<h3 class="sub">Where AI tokens went · 30 days</h3>';
    var ranked = Object.keys(mt).map(function (k) { return [k, mt[k]]; }).sort(function (a, b) { return b[1] - a[1]; }).slice(0, 6);
    if (ranked.length) {
      var max = ranked[0][1];
      ranked.forEach(function (r) {
        html += '<button class="mod-row" data-mod="' + esc(r[0]) + '"><span class="name">' + esc(r[0]) + '</span>' +
          '<span class="bar"><i style="width:' + ((r[1] / max) * 100).toFixed(1) + '%"></i></span><span class="mono small">' + fmt(r[1]) + '</span></button>';
      });
    } else {
      html += '<div class="empty small">Nothing yet. When an AI session reads or edits files in this folder, those tokens are added to the module the files belong to.</div>';
    }

    html += '<h3 class="sub">How modules depend on each other</h3>';
    html += '<div class="small muted">Arrows point from a module to the modules it imports. Click a module to trace it.</div>';
    html += '<div id="dep-map"></div><div class="inspector" id="dep-detail"></div>';
    html += '<div class="roles">';
    ['Entry', 'Bridge', 'Hub', 'Leaf'].forEach(function (r) {
      html += '<span><span class="dot" style="background:' + ROLE_COLOR[r] + '"></span>' + r + '</span><span>' + ROLE_TEXT[r] + '</span>';
    });
    host.innerHTML = html + '</div>';

    drawDeps(A);
    host.querySelectorAll('.mod-row').forEach(function (b) {
      b.addEventListener('click', function () { selectModule(b.getAttribute('data-mod')); });
    });
  }

  var depPos = {};
  function drawDeps(A) {
    var W = 300, PAD = 4, PH = 22, GX = 6, GY = 8, CW = 6.1;
    var order = ['Entry', 'Bridge', 'Hub', 'Leaf'];
    var labels = { Entry: 'ENTRY POINTS', Bridge: 'CONNECTORS', Hub: 'SHARED CORE', Leaf: 'LEAVES' };
    var y = 0, nodes = '', rows = '';
    depPos = {};
    order.forEach(function (role) {
      var mods = A.modules.filter(function (m) { return m.role === role; });
      if (!mods.length) return;
      rows += '<text x="' + PAD + '" y="' + (y + 9) + '" class="row-label">' + labels[role] + '</text>';
      y += 14;
      var lines = [], line = [], x = PAD;
      mods.forEach(function (m) {
        var name = m.id.length > 18 ? m.id.slice(0, 17) + '…' : m.id;
        var w = Math.round(16 + name.length * CW);
        if (line.length && x + w > W - PAD) { lines.push(line); line = []; x = PAD; }
        line.push({ m: m, w: w, x: x, name: name }); x += w + GX;
      });
      if (line.length) lines.push(line);
      lines.forEach(function (l) {
        var last = l[l.length - 1], used = last.x + last.w - l[0].x, off = (W - used) / 2 - l[0].x;
        l.forEach(function (it) {
          var px = it.x + off;
          depPos[it.m.id] = { x: px, y: y, w: it.w, m: it.m };
          nodes += '<g class="dep-node role-' + role + '" data-id="' + esc(it.m.id) + '" tabindex="0" role="button" aria-label="' + esc(it.m.id + ', ' + role) + '">' +
            '<rect x="' + px.toFixed(1) + '" y="' + y + '" width="' + it.w + '" height="' + PH + '" rx="6"/>' +
            '<text x="' + (px + it.w / 2).toFixed(1) + '" y="' + (y + 15) + '" text-anchor="middle">' + esc(it.name) + '</text></g>';
        });
        y += PH + GY;
      });
      y += 4;
    });
    var edges = '';
    A.edges.forEach(function (e) {
      var a = depPos[e.from], b = depPos[e.to];
      if (!a || !b) return;
      var ax = a.x + a.w / 2, bx = b.x + b.w / 2, d, y1, y2, cy;
      if (b.y > a.y) { y1 = a.y + PH; y2 = b.y - 2; cy = (y1 + y2) / 2; d = 'M' + ax + ' ' + y1 + ' C' + ax + ' ' + cy + ' ' + bx + ' ' + cy + ' ' + bx + ' ' + y2; }
      else if (b.y < a.y) { y1 = a.y; y2 = b.y + PH + 2; cy = (y1 + y2) / 2; d = 'M' + ax + ' ' + y1 + ' C' + ax + ' ' + cy + ' ' + bx + ' ' + cy + ' ' + bx + ' ' + y2; }
      else { y1 = a.y; d = 'M' + ax + ' ' + y1 + ' C' + ax + ' ' + (y1 - 16) + ' ' + bx + ' ' + (y1 - 16) + ' ' + bx + ' ' + (y1 - 2); }
      var sw = Math.min(2.5, 1 + Math.log2(e.weight + 1) * 0.4).toFixed(2);
      edges += '<path class="edge" data-from="' + esc(e.from) + '" data-to="' + esc(e.to) + '" d="' + d + '" stroke-width="' + sw + '" marker-end="url(#arr)"/>';
    });
    var defs = '<defs>' +
      '<marker id="arr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="var(--fg2)"/></marker>' +
      '<marker id="arr-out" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="var(--c-blue)"/></marker>' +
      '<marker id="arr-in" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="var(--c-orange)"/></marker></defs>';
    $('dep-map').innerHTML = '<svg class="dep-svg" id="dep-svg" viewBox="0 0 ' + W + ' ' + Math.max(40, y) + '" role="img" aria-label="Module dependency map">' + defs + rows + edges + nodes + '</svg>';
    document.querySelectorAll('.dep-node').forEach(function (g) {
      g.addEventListener('click', function () { selectModule(g.getAttribute('data-id')); });
      g.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectModule(g.getAttribute('data-id')); } });
    });
    var mt = D.moduleTokens || {};
    var initial = ui.mod && depPos[ui.mod] ? ui.mod : null;
    if (!initial) {
      var best = Object.keys(mt).filter(function (k) { return depPos[k]; }).sort(function (a, b) { return mt[b] - mt[a]; })[0];
      initial = best || (A.modules.filter(function (m) { return m.role === 'Hub'; })[0] || A.modules[0]).id;
    }
    selectModule(initial, true);
  }

  function selectModule(id, silent) {
    var A = D.arch, svg = $('dep-svg'), detail = $('dep-detail');
    if (!A || !svg) return;
    var p = depPos[id];
    if (!p) {
      detail.innerHTML = '<div><span class="mono strong">' + esc(id) + '</span> is not among the most connected modules shown above.</div>';
      return;
    }
    ui.mod = id; if (!silent) save();
    var outs = [], ins = [];
    svg.classList.add('has-sel');
    svg.querySelectorAll('.edge').forEach(function (e) {
      var f = e.getAttribute('data-from'), t = e.getAttribute('data-to');
      e.classList.remove('out', 'in');
      e.setAttribute('marker-end', 'url(#arr)');
      if (f === id) { e.classList.add('out'); e.setAttribute('marker-end', 'url(#arr-out)'); outs.push(t); }
      else if (t === id) { e.classList.add('in'); e.setAttribute('marker-end', 'url(#arr-in)'); ins.push(f); }
    });
    svg.querySelectorAll('.dep-node').forEach(function (g) {
      var gid = g.getAttribute('data-id');
      g.classList.toggle('sel', gid === id);
      g.classList.toggle('rel', outs.indexOf(gid) >= 0 || ins.indexOf(gid) >= 0);
    });
    var m = p.m, tokens = (D.moduleTokens || {})[id] || 0;
    detail.innerHTML =
      '<div class="row-between"><span class="mono strong">' + esc(id) + '</span><span class="pill" style="color:' + ROLE_COLOR[m.role] + '">' + m.role + '</span></div>' +
      '<div class="small muted">' + ROLE_TEXT[m.role] + '</div>' +
      '<div class="small">' + m.fileCount + ' files · AI tokens (30d): <span class="mono strong">' + fmt(tokens) + '</span></div>' +
      '<div class="small"><span class="k-out">Imports →</span> ' + (outs.length ? outs.map(esc).join(', ') : '<span class="muted">nothing shown</span>') + '</div>' +
      '<div class="small"><span class="k-in">← Imported by</span> ' + (ins.length ? ins.map(esc).join(', ') : '<span class="muted">nothing shown</span>') + '</div>';
  }

  renderLimits();
  renderCal();
  renderDay();
  renderArch();
  setInterval(renderLimits, 30000);
  if (ui.scroll) window.scrollTo(0, ui.scroll);
  var t = null;
  window.addEventListener('scroll', function () { clearTimeout(t); t = setTimeout(function () { ui.scroll = window.scrollY; save(); }, 150); });
})();
</script>
</body>
</html>`;
}
