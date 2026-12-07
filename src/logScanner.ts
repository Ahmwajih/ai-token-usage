import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveModuleIdFromRelPath, SUPPORTED_SOURCE_EXTENSIONS } from './projectAnalyzer';

export interface TokenBreakdown {
  input: number;
  output: number;
  total: number;
}

export interface DailyBucket {
  input: number;
  output: number;
  total: number;
  firstUsed?: string; // HH:mm local
  lastUsed?: string; // HH:mm local
  providers: Record<string, TokenBreakdown>;
  projects: Record<string, number>;
  moduleTokens: Record<string, number>;
}

export interface RateWindow {
  usedPercent: number;
  windowMinutes: number;
  resetsAt?: number; // epoch ms
}

export interface RateLimitSnapshot {
  provider: string;
  capturedAt: number; // epoch ms of the log event that carried the limits
  primary?: RateWindow;
  secondary?: RateWindow;
  planType?: string;
}

export interface ClaudeBlockInfo {
  startMs: number;
  endMs: number;
  tokens: number; // tokens in the current 5h block (0 when no active block)
  active: boolean;
  peakTokens: number; // largest completed 5h block in the last ~9 days
  weekTokens: number; // rolling 7-day Claude tokens
}

export interface DayLite {
  total: number;
  input: number;
  output: number;
  firstUsed?: string;
  lastUsed?: string;
  providers: Record<string, TokenBreakdown>;
}

export interface DaySummaryPoint {
  date: string;
  shortLabel: string;
  total: number;
}

export interface ScanSummary {
  todayDate: string;
  today: DailyBucket;
  activeProjectTokensToday: number;
  activeProjectModuleTokens: Record<string, number>;
  weekTotal: number;
  monthTotal: number;
  last7Days: DaySummaryPoint[];
  days: Record<string, DayLite>;
  earliestDate?: string;
  rateLimits: RateLimitSnapshot[];
  claude?: ClaudeBlockInfo;
  autoGoal: number;
}

interface FileCursor {
  offset: number;
  mtimeMs: number;
  size: number;
  detectedProject?: string;
  recentFiles?: string[];
  recentIds?: string[];
  codexLastTotal?: { input: number; output: number };
  messageCount?: number;
  sessionId?: string;
  skip?: boolean;
}

interface TokenIndexStore {
  version: number;
  cursors: Record<string, FileCursor>;
  dailyData: Record<string, DailyBucket>;
  hourly: Record<string, Record<string, number>>; // "YYYY-MM-DDTHH" -> provider -> tokens
  rateLimits: Record<string, RateLimitSnapshot>;
  sessionOwners: Record<string, string>; // sessionId -> file path (dedupes Gemini copies)
}

type SourceKind = 'claude' | 'codex' | 'gemini' | 'gemini-json' | 'custom';

interface LogFileTarget {
  filePath: string;
  kind: SourceKind;
  mtimeMs: number;
  size: number;
  pathHintProject?: string;
}

interface ScanContext {
  store: TokenIndexStore;
  activeWorkspaceNorm?: string;
  activeProjectKeys: Set<string>;
  activeProjectName?: string;
  hourlyCutoffMs: number;
}

type Obj = Record<string, unknown>;

const STORE_VERSION = 2;
const HISTORY_DAYS = 400;
const HOURLY_DAYS = 9;
const MAX_FILES_PER_SOURCE = 5000;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SHORT_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const FILE_PATH_TOKEN_RE =
  /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|py|rs|go|java|kt|cs|cpp|c|h)\b/g;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function n(val: unknown): number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
}

export function formatLocalDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatLocalTimeHHMM(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function hourKeyToMs(key: string): number {
  const [d, h] = key.split('T');
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(y, m - 1, dd, Number(h)).getTime();
}

function normalizeFsPath(p: string): string {
  return path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
}

export function computeClaudeSlug(workspacePath: string): string {
  return path.resolve(workspacePath).replace(/[^a-zA-Z0-9]/g, '-');
}

export function computeGeminiHash(workspacePath: string): string {
  return crypto.createHash('sha256').update(path.resolve(workspacePath)).digest('hex');
}

function parseTimestamp(obj: Obj, fallbackMs: number): Date {
  const msg = isObj(obj.message) ? obj.message : undefined;
  const raw = obj.timestamp ?? obj.ts ?? obj.created_at ?? obj.createdAt ?? obj.time ?? msg?.timestamp;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const d = new Date(raw < 1e12 ? raw * 1000 : raw);
    if (!isNaN(d.getTime())) {
      return d;
    }
  } else if (typeof raw === 'string' && raw.length > 0) {
    const d = new Date(raw);
    if (!isNaN(d.getTime())) {
      return d;
    }
  }
  return new Date(fallbackMs);
}

function extractCwdCandidate(obj: Obj): string | undefined {
  const payload = isObj(obj.payload) ? obj.payload : undefined;
  const context = isObj(obj.context) ? obj.context : undefined;
  const candidates = [obj.cwd, obj.projectPath, obj.workspacePath, obj.workdir, payload?.cwd, context?.cwd];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0 && path.isAbsolute(c)) {
      return normalizeFsPath(c);
    }
  }
  return undefined;
}

function isSubpathMatch(projKey: string, workspaceNorm: string | undefined): boolean {
  if (!workspaceNorm || !projKey.startsWith('cwd:')) {
    return false;
  }
  const cwd = projKey.slice(4);
  return cwd === workspaceNorm || cwd.startsWith(workspaceNorm + '/');
}

function extractRelativeSourcePaths(rawLine: string, baseRoot: string | undefined): string[] {
  const found = new Set<string>();
  const baseNoSlash = baseRoot ? baseRoot.replace(/^\//, '') : undefined;
  FILE_PATH_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_PATH_TOKEN_RE.exec(rawLine)) !== null && found.size < 8) {
    let candidate = m[0].replace(/\\/g, '/');
    if (!SUPPORTED_SOURCE_EXTENSIONS.has(path.posix.extname(candidate).toLowerCase())) {
      continue;
    }
    if (baseNoSlash && candidate.startsWith(baseNoSlash + '/')) {
      candidate = candidate.slice(baseNoSlash.length + 1);
    }
    if (
      candidate.startsWith('Users/') ||
      candidate.startsWith('home/') ||
      candidate.includes('node_modules/')
    ) {
      continue;
    }
    found.add(candidate);
  }
  return Array.from(found);
}

function pushRecentId(state: FileCursor, id: string): boolean {
  const ids = state.recentIds ?? (state.recentIds = []);
  if (ids.includes(id)) {
    return false;
  }
  ids.push(id);
  if (ids.length > 400) {
    ids.splice(0, ids.length - 400);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

function ensureDailyBucket(store: TokenIndexStore, dateKey: string): DailyBucket {
  let bucket = store.dailyData[dateKey];
  if (!bucket) {
    bucket = { input: 0, output: 0, total: 0, providers: {}, projects: {}, moduleTokens: {} };
    store.dailyData[dateKey] = bucket;
  }
  return bucket;
}

function recordUsage(
  ctx: ScanContext,
  provider: string,
  input: number,
  output: number,
  when: Date,
  state: FileCursor,
  pathHint: string | undefined
): void {
  const total = input + output;
  if (total <= 0) {
    return;
  }
  const store = ctx.store;
  const dateKey = formatLocalDateKey(when);
  const hhmm = formatLocalTimeHHMM(when);
  const bucket = ensureDailyBucket(store, dateKey);
  bucket.input += input;
  bucket.output += output;
  bucket.total += total;
  if (!bucket.firstUsed || hhmm < bucket.firstUsed) {
    bucket.firstUsed = hhmm;
  }
  if (!bucket.lastUsed || hhmm > bucket.lastUsed) {
    bucket.lastUsed = hhmm;
  }
  const prov = bucket.providers[provider] ?? { input: 0, output: 0, total: 0 };
  prov.input += input;
  prov.output += output;
  prov.total += total;
  bucket.providers[provider] = prov;

  const projKey = state.detectedProject ?? pathHint;
  if (projKey) {
    bucket.projects[projKey] = (bucket.projects[projKey] ?? 0) + total;
  }

  if (when.getTime() >= ctx.hourlyCutoffMs) {
    const hourKey = `${dateKey}T${String(when.getHours()).padStart(2, '0')}`;
    const hour = store.hourly[hourKey] ?? (store.hourly[hourKey] = {});
    hour[provider] = (hour[provider] ?? 0) + total;
  }

  // Module attribution: credit tokens to modules whose files were mentioned recently in this session.
  let projLabel: string | undefined;
  if (
    projKey &&
    ctx.activeProjectName &&
    (ctx.activeProjectKeys.has(projKey) ||
      (pathHint !== undefined && ctx.activeProjectKeys.has(pathHint)) ||
      isSubpathMatch(projKey, ctx.activeWorkspaceNorm))
  ) {
    projLabel = ctx.activeProjectName;
  } else if (projKey?.startsWith('cwd:')) {
    projLabel = path.posix.basename(projKey.slice(4));
  }
  const recent = state.recentFiles ?? [];
  if (projLabel && recent.length > 0) {
    const mods = Array.from(new Set(recent.map((rel) => resolveModuleIdFromRelPath(rel))));
    const share = Math.max(1, Math.round(total / mods.length));
    for (const modId of mods) {
      const modKey = `${projLabel}::${modId}`;
      bucket.moduleTokens[modKey] = (bucket.moduleTokens[modKey] ?? 0) + share;
    }
  }
}

// ---------------------------------------------------------------------------
// Provider-specific parsing
// ---------------------------------------------------------------------------

function parseWindow(raw: unknown, eventMs: number): RateWindow | undefined {
  if (!isObj(raw)) {
    return undefined;
  }
  const used = Number(raw.used_percent ?? raw.usedPercent);
  if (!Number.isFinite(used)) {
    return undefined;
  }
  const windowMinutes = Number(raw.window_minutes ?? raw.windowMinutes) || 0;
  let resetsAt: number | undefined;
  const ra = raw.resets_at ?? raw.resetsAt;
  const rin = raw.resets_in_seconds ?? raw.resetsInSeconds;
  if (typeof ra === 'number' && Number.isFinite(ra)) {
    resetsAt = ra < 1e12 ? ra * 1000 : ra;
  } else if (typeof ra === 'string') {
    const t = Date.parse(ra);
    if (!isNaN(t)) {
      resetsAt = t;
    }
  } else if (typeof rin === 'number' && Number.isFinite(rin)) {
    resetsAt = eventMs + rin * 1000;
  }
  return { usedPercent: Math.max(0, used), windowMinutes, resetsAt };
}

function captureCodexRateLimits(store: TokenIndexStore, rl: Obj, eventMs: number): void {
  let primary = parseWindow(rl.primary, eventMs);
  let secondary = parseWindow(rl.secondary, eventMs);
  // Older Codex builds used flat keys.
  if (!primary && rl.primary_used_percent !== undefined) {
    primary = parseWindow(
      {
        used_percent: rl.primary_used_percent,
        window_minutes: rl.primary_window_minutes,
        resets_in_seconds: rl.primary_resets_in_seconds,
      },
      eventMs
    );
  }
  if (!secondary && rl.secondary_used_percent !== undefined) {
    secondary = parseWindow(
      {
        used_percent: rl.secondary_used_percent,
        window_minutes: rl.secondary_window_minutes,
        resets_in_seconds: rl.secondary_resets_in_seconds,
      },
      eventMs
    );
  }
  if (!primary && !secondary) {
    return;
  }
  if (primary && secondary && primary.windowMinutes > secondary.windowMinutes) {
    [primary, secondary] = [secondary, primary];
  }
  const prev = store.rateLimits['Codex CLI'];
  if (prev && prev.capturedAt > eventMs) {
    return;
  }
  store.rateLimits['Codex CLI'] = {
    provider: 'Codex CLI',
    capturedAt: eventMs,
    primary,
    secondary,
    planType: typeof rl.plan_type === 'string' ? rl.plan_type : prev?.planType,
  };
}

function handleClaudeLine(obj: Obj, ctx: ScanContext, state: FileCursor, target: LogFileTarget): void {
  const msg = isObj(obj.message) ? obj.message : undefined;
  const usage = msg && isObj(msg.usage) ? msg.usage : undefined;
  if (!msg || !usage || msg.model === '<synthetic>') {
    return;
  }
  // Claude Code writes one line per content block with identical usage; count each API response once.
  const id = typeof msg.id === 'string' ? msg.id : '';
  const rid = typeof obj.requestId === 'string' ? obj.requestId : '';
  if ((id || rid) && !pushRecentId(state, `${id}:${rid}`)) {
    return;
  }
  const input =
    n(usage.input_tokens) + n(usage.cache_creation_input_tokens) + n(usage.cache_read_input_tokens);
  const output = n(usage.output_tokens);
  recordUsage(ctx, 'Claude Code', input, output, parseTimestamp(obj, target.mtimeMs), state, target.pathHintProject);
}

function handleCodexLine(obj: Obj, ctx: ScanContext, state: FileCursor, target: LogFileTarget): void {
  const payload = isObj(obj.payload) ? obj.payload : undefined;
  const when = parseTimestamp(obj, target.mtimeMs);
  const info = payload && isObj(payload.info) ? payload.info : undefined;

  const rl = payload?.rate_limits ?? obj.rate_limits ?? info?.rate_limits;
  if (isObj(rl)) {
    captureCodexRateLimits(ctx.store, rl, when.getTime());
  }

  let input = 0;
  let output = 0;
  if (payload?.type === 'token_count') {
    if (info) {
      const tot = isObj(info.total_token_usage) ? info.total_token_usage : undefined;
      const last = isObj(info.last_token_usage) ? info.last_token_usage : undefined;
      if (tot) {
        // Codex can emit the same token_count more than once: use deltas of the cumulative total.
        const ti = n(tot.input_tokens);
        const to = n(tot.output_tokens);
        const prev = state.codexLastTotal;
        if (prev && ti >= prev.input && to >= prev.output) {
          input = ti - prev.input;
          output = to - prev.output;
        } else if (prev) {
          input = last ? n(last.input_tokens) : ti;
          output = last ? n(last.output_tokens) : to;
        } else {
          input = ti;
          output = to;
        }
        state.codexLastTotal = { input: ti, output: to };
      } else if (last) {
        input = n(last.input_tokens);
        output = n(last.output_tokens);
      }
    }
  } else {
    const resp = isObj(obj.response) ? obj.response : undefined;
    const u = obj.usage ?? resp?.usage;
    if (isObj(u)) {
      input = n(u.input_tokens ?? u.prompt_tokens);
      output = n(u.output_tokens ?? u.completion_tokens);
    }
  }
  if (input + output > 0) {
    recordUsage(ctx, 'Codex CLI', input, output, when, state, target.pathHintProject);
  }
}

function parseGeminiTokens(obj: Obj): { input: number; output: number } | undefined {
  if (isObj(obj.tokens)) {
    const t = obj.tokens;
    const input = n(t.input); // already includes cached tokens
    const output = n(t.output) + n(t.thoughts);
    if (input + output > 0) {
      return { input, output };
    }
  }
  const resp = isObj(obj.response) ? obj.response : undefined;
  const meta = obj.usageMetadata ?? resp?.usageMetadata;
  if (isObj(meta)) {
    const input = n(meta.promptTokenCount);
    const output = n(meta.candidatesTokenCount) + n(meta.thoughtsTokenCount);
    if (input + output > 0) {
      return { input, output };
    }
  }
  return undefined;
}

function claimSession(ctx: ScanContext, state: FileCursor, sessionId: string, filePath: string): boolean {
  const owner = ctx.store.sessionOwners[sessionId];
  if (owner && owner !== filePath && fs.existsSync(owner)) {
    state.skip = true;
    return false;
  }
  ctx.store.sessionOwners[sessionId] = filePath;
  state.sessionId = sessionId;
  return true;
}

function handleGeminiLine(obj: Obj, ctx: ScanContext, state: FileCursor, target: LogFileTarget): void {
  if (typeof obj.sessionId === 'string' && typeof obj.type !== 'string') {
    if (!claimSession(ctx, state, obj.sessionId, target.filePath)) {
      return;
    }
    if (typeof obj.projectHash === 'string') {
      state.detectedProject = `hash:${obj.projectHash}`;
    }
    return;
  }
  if (state.skip) {
    return;
  }
  const parsed = parseGeminiTokens(obj);
  if (!parsed) {
    return;
  }
  if (typeof obj.id === 'string' && !pushRecentId(state, obj.id)) {
    return;
  }
  recordUsage(ctx, 'Gemini CLI', parsed.input, parsed.output, parseTimestamp(obj, target.mtimeMs), state, target.pathHintProject);
}

function handleCustomLine(obj: Obj, ctx: ScanContext, state: FileCursor, target: LogFileTarget): void {
  const provider =
    typeof obj.provider === 'string' && obj.provider.trim().length > 0 ? obj.provider.trim().slice(0, 32) : 'Custom AI';
  const tok = obj.tokens ?? obj.usage;
  let input = 0;
  let output = 0;
  if (typeof tok === 'number') {
    input = n(tok);
  } else if (isObj(tok)) {
    input = n(tok.input ?? tok.input_tokens ?? tok.prompt_tokens ?? tok.promptTokenCount);
    output = n(tok.output ?? tok.output_tokens ?? tok.completion_tokens ?? tok.candidatesTokenCount);
    if (input + output === 0) {
      input = n(tok.total ?? tok.total_tokens);
    }
  }
  if (input + output > 0) {
    recordUsage(ctx, provider, input, output, parseTimestamp(obj, target.mtimeMs), state, target.pathHintProject);
  }
}

function passesPrefilter(kind: SourceKind, line: string): boolean {
  switch (kind) {
    case 'claude':
      return line.includes('"usage"');
    case 'codex':
      return (
        line.includes('token_count') ||
        line.includes('rate_limits') ||
        line.includes('session_meta') ||
        line.includes('turn_context') ||
        line.includes('"usage"')
      );
    case 'gemini':
      return line.includes('"tokens"') || line.includes('usageMetadata') || line.includes('sessionId');
    default:
      return true;
  }
}

// ---------------------------------------------------------------------------
// File readers
// ---------------------------------------------------------------------------

async function streamJsonl(target: LogFileTarget, prev: FileCursor | undefined, ctx: ScanContext): Promise<FileCursor> {
  const startOffset = prev && target.size >= prev.offset ? prev.offset : 0;
  const state: FileCursor = {
    offset: startOffset,
    mtimeMs: target.mtimeMs,
    size: target.size,
    detectedProject: prev?.detectedProject,
    recentFiles: prev?.recentFiles ? [...prev.recentFiles] : [],
    recentIds: prev?.recentIds ? [...prev.recentIds] : [],
    codexLastTotal: prev?.codexLastTotal,
    sessionId: prev?.sessionId,
    skip: prev?.skip,
  };
  if (startOffset >= target.size) {
    state.offset = target.size;
    return state;
  }

  let consumed = startOffset;
  const handleLine = (buf: Buffer): void => {
    const trimmed = buf.toString('utf8').trim();
    if (!trimmed.startsWith('{')) {
      return;
    }
    if (state.skip && target.kind === 'gemini') {
      return;
    }
    const baseRoot =
      ctx.activeWorkspaceNorm ??
      (state.detectedProject?.startsWith('cwd:') ? state.detectedProject.slice(4) : undefined);
    const mentioned = extractRelativeSourcePaths(trimmed.slice(0, 16384), baseRoot);
    if (mentioned.length > 0) {
      state.recentFiles = mentioned.slice(0, 6);
    }
    if (!passesPrefilter(target.kind, trimmed)) {
      return;
    }
    let obj: Obj;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isObj(parsed)) {
        return;
      }
      obj = parsed;
    } catch {
      return;
    }
    const cwd = extractCwdCandidate(obj);
    if (cwd) {
      state.detectedProject = `cwd:${cwd}`;
    }
    switch (target.kind) {
      case 'claude':
        handleClaudeLine(obj, ctx, state, target);
        break;
      case 'codex':
        handleCodexLine(obj, ctx, state, target);
        break;
      case 'gemini':
        handleGeminiLine(obj, ctx, state, target);
        break;
      default:
        handleCustomLine(obj, ctx, state, target);
    }
  };

  await new Promise<void>((resolve) => {
    const stream = fs.createReadStream(target.filePath, {
      start: startOffset,
      end: target.size - 1,
      highWaterMark: 64 * 1024,
    });
    let remainder: Buffer = Buffer.alloc(0);
    stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      const combined = remainder.length > 0 ? Buffer.concat([remainder, buf]) : buf;
      let lineStart = 0;
      for (let i = 0; i < combined.length; i++) {
        if (combined[i] === 0x0a) {
          handleLine(combined.subarray(lineStart, i));
          consumed += i - lineStart + 1;
          lineStart = i + 1;
        }
      }
      remainder = combined.subarray(lineStart);
    });
    stream.on('end', () => {
      if (remainder.length > 0) {
        const text = remainder.toString('utf8').trim();
        if (text.startsWith('{') && text.endsWith('}')) {
          handleLine(remainder);
          consumed += remainder.length;
        }
      }
      resolve();
    });
    stream.on('error', () => resolve());
  });

  state.offset = consumed;
  state.recentFiles = (state.recentFiles ?? []).slice(0, 6);
  return state;
}

function processGeminiJsonFile(target: LogFileTarget, prev: FileCursor | undefined, ctx: ScanContext): FileCursor {
  const state: FileCursor = {
    offset: target.size,
    mtimeMs: target.mtimeMs,
    size: target.size,
    detectedProject: prev?.detectedProject ?? target.pathHintProject,
    recentFiles: prev?.recentFiles ? [...prev.recentFiles] : [],
    recentIds: prev?.recentIds ? [...prev.recentIds] : [],
    messageCount: prev?.messageCount ?? 0,
    sessionId: prev?.sessionId,
    skip: prev?.skip,
  };
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(target.filePath, 'utf8'));
  } catch {
    return state; // possibly mid-write; mtime will change and we will retry
  }
  if (!isObj(data)) {
    return state;
  }
  if (typeof data.sessionId === 'string' && !claimSession(ctx, state, data.sessionId, target.filePath)) {
    return state;
  }
  if (typeof data.projectHash === 'string') {
    state.detectedProject = `hash:${data.projectHash}`;
  }
  const msgs = Array.isArray(data.messages) ? data.messages : [];
  const start = Math.max(0, Math.min(state.messageCount ?? 0, msgs.length) - 3);
  for (let i = start; i < msgs.length; i++) {
    const m: unknown = msgs[i];
    if (!isObj(m)) {
      continue;
    }
    const raw = JSON.stringify(m).slice(0, 16384);
    const mentioned = extractRelativeSourcePaths(raw, ctx.activeWorkspaceNorm);
    if (mentioned.length > 0) {
      state.recentFiles = mentioned.slice(0, 6);
    }
    const parsed = parseGeminiTokens(m);
    if (!parsed) {
      continue;
    }
    const id = typeof m.id === 'string' ? m.id : `${i}`;
    if (!pushRecentId(state, id)) {
      continue;
    }
    recordUsage(ctx, 'Gemini CLI', parsed.input, parsed.output, parseTimestamp(m, target.mtimeMs), state, target.pathHintProject);
  }
  state.messageCount = msgs.length;
  return state;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

function uniqueRoots(roots: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of roots) {
    let real = r;
    try {
      real = fs.realpathSync(r);
    } catch {
      continue; // does not exist
    }
    if (!seen.has(real)) {
      seen.add(real);
      out.push(real);
    }
  }
  return out;
}

function collectLogFiles(
  rootDir: string,
  kind: 'claude' | 'codex' | 'gemini' | 'custom',
  cutoffMs: number,
  out: LogFileTarget[],
  seen: Set<string>
): void {
  const found: LogFileTarget[] = [];
  const stack: string[] = [rootDir];
  let visited = 0;
  while (stack.length > 0 && visited < 20000) {
    const dir = stack.pop()!;
    visited++;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && e.name !== '.git') {
          stack.push(full);
        }
        continue;
      }
      if (!e.isFile()) {
        continue;
      }
      let k: SourceKind | undefined;
      if (e.name.endsWith('.jsonl')) {
        k = kind;
      } else if (
        kind === 'gemini' &&
        e.name.startsWith('session-') &&
        e.name.endsWith('.json') &&
        path.basename(dir) === 'chats'
      ) {
        k = 'gemini-json';
      }
      if (!k || seen.has(full)) {
        continue;
      }
      let st: fs.Stats;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (st.mtimeMs < cutoffMs) {
        continue;
      }
      seen.add(full);
      const rel = path.relative(rootDir, full).split(path.sep);
      let hint: string | undefined;
      if (kind === 'claude' && rel.length >= 2) {
        hint = `slug:${rel[0]}`;
      } else if (kind === 'gemini' && rel.length >= 2 && /^[a-f0-9]{64}$/.test(rel[0])) {
        hint = `hash:${rel[0]}`;
      }
      found.push({ filePath: full, kind: k, mtimeMs: st.mtimeMs, size: st.size, pathHintProject: hint });
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  out.push(...found.slice(0, MAX_FILES_PER_SOURCE));
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function emptyStore(): TokenIndexStore {
  return { version: STORE_VERSION, cursors: {}, dailyData: {}, hourly: {}, rateLimits: {}, sessionOwners: {} };
}

function loadTokenIndex(storageDir: string): TokenIndexStore {
  const indexPath = path.join(storageDir, 'token-index.json');
  try {
    if (fs.existsSync(indexPath)) {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as TokenIndexStore;
      if (parsed && parsed.version === STORE_VERSION && parsed.cursors && parsed.dailyData) {
        parsed.hourly = parsed.hourly ?? {};
        parsed.rateLimits = parsed.rateLimits ?? {};
        parsed.sessionOwners = parsed.sessionOwners ?? {};
        return parsed;
      }
    }
  } catch {
    // corrupt or old format -> rebuild from logs
  }
  return emptyStore();
}

function saveTokenIndex(storageDir: string, store: TokenIndexStore): void {
  try {
    fs.mkdirSync(storageDir, { recursive: true });
    const now = Date.now();
    const dayCutoff = formatLocalDateKey(new Date(now - HISTORY_DAYS * DAY_MS));
    for (const key of Object.keys(store.dailyData)) {
      if (key < dayCutoff) {
        delete store.dailyData[key];
      }
    }
    const hourCutoff = now - HOURLY_DAYS * DAY_MS;
    for (const key of Object.keys(store.hourly)) {
      if (hourKeyToMs(key) < hourCutoff) {
        delete store.hourly[key];
      }
    }
    fs.writeFileSync(path.join(storageDir, 'token-index.json'), JSON.stringify(store), 'utf8');
  } catch {
    // non-fatal
  }
}

// ---------------------------------------------------------------------------
// Derived metrics
// ---------------------------------------------------------------------------

function computeClaudeBlock(hourly: Record<string, Record<string, number>>, nowMs: number): ClaudeBlockInfo | undefined {
  const entries = Object.entries(hourly)
    .map(([k, v]) => ({ ms: hourKeyToMs(k), t: v['Claude Code'] ?? 0 }))
    .filter((e) => e.t > 0 && !isNaN(e.ms))
    .sort((a, b) => a.ms - b.ms);
  if (entries.length === 0) {
    return undefined;
  }
  // Same heuristic as Claude's session windows: a block starts at the first active hour and lasts 5h.
  const blocks: { start: number; tokens: number }[] = [];
  for (const e of entries) {
    const cur = blocks[blocks.length - 1];
    if (!cur || e.ms >= cur.start + FIVE_HOURS_MS) {
      blocks.push({ start: e.ms, tokens: e.t });
    } else {
      cur.tokens += e.t;
    }
  }
  const last = blocks[blocks.length - 1];
  const active = nowMs < last.start + FIVE_HOURS_MS;
  const completed = active ? blocks.slice(0, -1) : blocks;
  const peak = completed.reduce((mx, b) => Math.max(mx, b.tokens), 0) || last.tokens;
  const weekTokens = entries.filter((e) => e.ms >= nowMs - 7 * DAY_MS).reduce((s, e) => s + e.t, 0);
  return {
    startMs: last.start,
    endMs: last.start + FIVE_HOURS_MS,
    tokens: active ? last.tokens : 0,
    active,
    peakTokens: peak,
    weekTokens,
  };
}

function computeAutoGoal(store: TokenIndexStore, now: Date): number {
  const past: number[] = [];
  for (let offset = 1; offset <= 30; offset++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    const total = store.dailyData[formatLocalDateKey(d)]?.total ?? 0;
    if (total > 0) {
      past.push(total);
    }
  }
  if (past.length === 0) {
    return 150000;
  }
  past.sort((a, b) => a - b);
  const p75 = past[Math.floor((past.length - 1) * 0.75)];
  const step = p75 >= 10_000_000 ? 1_000_000 : p75 >= 1_000_000 ? 100_000 : 10_000;
  return Math.max(20_000, Math.ceil(p75 / step) * step);
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function scanLocalTokenLogs(
  workspaceRoot: string | undefined,
  globalStoragePath: string
): Promise<ScanSummary> {
  const home = os.homedir();
  const store = loadTokenIndex(globalStoragePath);
  const nowMs = Date.now();

  const activeWorkspaceNorm = workspaceRoot ? normalizeFsPath(workspaceRoot) : undefined;
  const activeProjectName = workspaceRoot ? path.basename(path.resolve(workspaceRoot)) : undefined;
  const activeProjectKeys = new Set<string>();
  if (workspaceRoot && activeWorkspaceNorm) {
    activeProjectKeys.add(`cwd:${activeWorkspaceNorm}`);
    activeProjectKeys.add(`slug:${computeClaudeSlug(workspaceRoot)}`);
    activeProjectKeys.add(`hash:${computeGeminiHash(workspaceRoot)}`);
  }
  const ctx: ScanContext = {
    store,
    activeWorkspaceNorm,
    activeProjectKeys,
    activeProjectName,
    hourlyCutoffMs: nowMs - HOURLY_DAYS * DAY_MS,
  };

  const claudeBases = process.env.CLAUDE_CONFIG_DIR
    ? process.env.CLAUDE_CONFIG_DIR.split(',').map((s) => s.trim()).filter(Boolean)
    : [path.join(home, '.claude'), path.join(home, '.config', 'claude')];
  const codexBase = process.env.CODEX_HOME || path.join(home, '.codex');

  const cutoff = nowMs - HISTORY_DAYS * DAY_MS;
  const targets: LogFileTarget[] = [];
  const seen = new Set<string>();
  for (const r of uniqueRoots(claudeBases.map((b) => path.join(b, 'projects')))) {
    collectLogFiles(r, 'claude', cutoff, targets, seen);
  }
  for (const r of uniqueRoots([path.join(codexBase, 'sessions'), path.join(codexBase, 'archived_sessions')])) {
    collectLogFiles(r, 'codex', cutoff, targets, seen);
  }
  for (const r of uniqueRoots([path.join(home, '.gemini', 'tmp')])) {
    collectLogFiles(r, 'gemini', cutoff, targets, seen);
  }
  for (const r of uniqueRoots([path.join(home, '.ai-token-usage', 'custom')])) {
    collectLogFiles(r, 'custom', cutoff, targets, seen);
  }

  let dirty = false;
  for (const target of targets) {
    const prev = store.cursors[target.filePath];
    if (prev && prev.mtimeMs === target.mtimeMs && prev.size === target.size) {
      continue;
    }
    if (prev?.skip) {
      store.cursors[target.filePath] = { ...prev, mtimeMs: target.mtimeMs, size: target.size, offset: target.size };
      dirty = true;
      continue;
    }
    store.cursors[target.filePath] =
      target.kind === 'gemini-json' ? processGeminiJsonFile(target, prev, ctx) : await streamJsonl(target, prev, ctx);
    dirty = true;
  }
  if (dirty) {
    saveTokenIndex(globalStoragePath, store);
  }

  const now = new Date(nowMs);
  const todayDate = formatLocalDateKey(now);
  const today: DailyBucket = store.dailyData[todayDate] ?? {
    input: 0,
    output: 0,
    total: 0,
    providers: {},
    projects: {},
    moduleTokens: {},
  };

  let activeProjectTokensToday = 0;
  if (activeWorkspaceNorm) {
    for (const [projKey, count] of Object.entries(today.projects)) {
      if (activeProjectKeys.has(projKey) || isSubpathMatch(projKey, activeWorkspaceNorm)) {
        activeProjectTokensToday += count;
      }
    }
  }

  let weekTotal = 0;
  let monthTotal = 0;
  const last7Days: DaySummaryPoint[] = [];
  const activeProjectModuleTokens: Record<string, number> = {};
  for (let offset = 29; offset >= 0; offset--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    const key = formatLocalDateKey(d);
    const bucket = store.dailyData[key];
    const total = bucket?.total ?? 0;
    monthTotal += total;
    if (offset < 7) {
      weekTotal += total;
      last7Days.push({ date: key, shortLabel: SHORT_WEEKDAYS[d.getDay()], total });
    }
    if (bucket && activeProjectName) {
      const prefix = `${activeProjectName}::`;
      for (const [modKey, tok] of Object.entries(bucket.moduleTokens)) {
        if (modKey.startsWith(prefix)) {
          const modId = modKey.slice(prefix.length);
          activeProjectModuleTokens[modId] = (activeProjectModuleTokens[modId] ?? 0) + tok;
        }
      }
    }
  }

  const days: Record<string, DayLite> = {};
  let earliestDate: string | undefined;
  for (const [key, b] of Object.entries(store.dailyData)) {
    if (b.total <= 0) {
      continue;
    }
    days[key] = {
      total: b.total,
      input: b.input,
      output: b.output,
      firstUsed: b.firstUsed,
      lastUsed: b.lastUsed,
      providers: b.providers,
    };
    if (!earliestDate || key < earliestDate) {
      earliestDate = key;
    }
  }

  return {
    todayDate,
    today,
    activeProjectTokensToday,
    activeProjectModuleTokens,
    weekTotal,
    monthTotal,
    last7Days,
    days,
    earliestDate,
    rateLimits: Object.values(store.rateLimits),
    claude: computeClaudeBlock(store.hourly, nowMs),
    autoGoal: computeAutoGoal(store, now),
  };
}
