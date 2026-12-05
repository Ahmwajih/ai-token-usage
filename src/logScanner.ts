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
  lastUsed?: string;  // HH:mm local
  providers: Record<string, TokenBreakdown>;
  projects: Record<string, number>;
  moduleTokens: Record<string, number>;
}

export interface FileCursor {
  offset: number;
  mtimeMs: number;
  detectedProject?: string;
  recentFiles?: string[];
}

interface TokenIndexStore {
  version: number;
  cursors: Record<string, FileCursor>;
  dailyData: Record<string, DailyBucket>;
}

export interface DaySummaryPoint {
  date: string;       // YYYY-MM-DD
  shortLabel: string; // e.g. Mon, Tue
  total: number;
}

export interface ScanSummary {
  todayDate: string;
  today: DailyBucket;
  activeProjectTokensToday: number;
  activeProjectModuleTokens: Record<string, number>; // moduleId -> tokens (30d + today)
  weekTotal: number;
  monthTotal: number;
  last7Days: DaySummaryPoint[];
  last28Days: DaySummaryPoint[];
}

type SourceKind = 'claude' | 'codex' | 'gemini' | 'custom';

interface LogFileTarget {
  filePath: string;
  kind: SourceKind;
  pathHintProject?: string;
}

const SHORT_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MAX_JSONL_FILES_PER_SOURCE = 600;
const FILE_PATH_TOKEN_RE = /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|py|rs|go|java|kt|cs|cpp|c|h)\b/g;

export function formatLocalDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatLocalTimeHHMM(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function normalizeFsPath(p: string): string {
  return path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
}

export function computeClaudeSlug(workspacePath: string): string {
  return path.resolve(workspacePath).replace(/[^a-zA-Z0-9]/g, '-');
}

export function computeGeminiHash(workspacePath: string): string {
  const normalized = path.resolve(workspacePath);
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function collectJsonlFiles(rootDir: string, kind: SourceKind): LogFileTarget[] {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const targets: LogFileTarget[] = [];
  const stack: string[] = [rootDir];

  while (stack.length > 0 && targets.length < MAX_JSONL_FILES_PER_SOURCE) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (targets.length >= MAX_JSONL_FILES_PER_SOURCE) {
        break;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const rel = path.relative(rootDir, fullPath).split(path.sep);
        let pathHintProject: string | undefined;
        if (kind === 'claude' && rel.length >= 2) {
          pathHintProject = `slug:${rel[0]}`;
        } else if (kind === 'gemini' && rel.length >= 2) {
          pathHintProject = `hash:${rel[0]}`;
        }
        targets.push({ filePath: fullPath, kind, pathHintProject });
      }
    }
  }
  return targets;
}

function ensureDailyBucket(store: TokenIndexStore, dateKey: string): DailyBucket {
  let bucket = store.dailyData[dateKey];
  if (!bucket) {
    bucket = {
      input: 0,
      output: 0,
      total: 0,
      providers: {},
      projects: {},
      moduleTokens: {},
    };
    store.dailyData[dateKey] = bucket;
  }
  return bucket;
}

function safeNumber(val: unknown): number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
}

function parseTimestamp(obj: Record<string, unknown>, fallbackMs: number): Date {
  const raw =
    obj.timestamp ??
    obj.ts ??
    obj.created_at ??
    obj.createdAt ??
    obj.time ??
    (typeof obj.message === 'object' && obj.message !== null
      ? (obj.message as Record<string, unknown>).timestamp
      : undefined);

  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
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

function extractCwdCandidate(obj: Record<string, unknown>): string | undefined {
  const candidates = [
    obj.cwd,
    obj.projectPath,
    obj.workspacePath,
    obj.workdir,
    typeof obj.payload === 'object' && obj.payload !== null
      ? (obj.payload as Record<string, unknown>).cwd
      : undefined,
    typeof obj.context === 'object' && obj.context !== null
      ? (obj.context as Record<string, unknown>).cwd
      : undefined,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0 && path.isAbsolute(c)) {
      return normalizeFsPath(c);
    }
  }
  return undefined;
}

function extractUsageForKind(
  kind: SourceKind,
  obj: Record<string, unknown>
): { provider: string; input: number; output: number } | undefined {
  if (kind === 'claude') {
    const msg =
      typeof obj.message === 'object' && obj.message !== null
        ? (obj.message as Record<string, unknown>)
        : obj;
    const usage =
      typeof msg.usage === 'object' && msg.usage !== null
        ? (msg.usage as Record<string, unknown>)
        : undefined;
    if (!usage) {
      return undefined;
    }
    const input = safeNumber(usage.input_tokens) + safeNumber(usage.cache_read_input_tokens);
    const output = safeNumber(usage.output_tokens);
    if (input + output === 0) {
      return undefined;
    }
    return { provider: 'Claude Code', input, output };
  }

  if (kind === 'codex') {
    const payload =
      typeof obj.payload === 'object' && obj.payload !== null
        ? (obj.payload as Record<string, unknown>)
        : undefined;
    const info =
      payload && typeof payload.info === 'object' && payload.info !== null
        ? (payload.info as Record<string, unknown>)
        : undefined;
    const resp =
      typeof obj.response === 'object' && obj.response !== null
        ? (obj.response as Record<string, unknown>)
        : undefined;

    const usageRaw =
      obj.usage ??
      resp?.usage ??
      payload?.usage ??
      info?.last_token_usage;

    if (typeof usageRaw !== 'object' || usageRaw === null) {
      return undefined;
    }
    const u = usageRaw as Record<string, unknown>;
    const input = safeNumber(u.input_tokens ?? u.prompt_tokens) + safeNumber(u.cached_input_tokens);
    const output = safeNumber(u.output_tokens ?? u.completion_tokens);
    if (input + output === 0) {
      return undefined;
    }
    return { provider: 'Codex CLI', input, output };
  }

  if (kind === 'gemini') {
    const metaRaw =
      obj.usageMetadata ??
      (typeof obj.response === 'object' && obj.response !== null
        ? (obj.response as Record<string, unknown>).usageMetadata
        : undefined);
    if (typeof metaRaw !== 'object' || metaRaw === null) {
      return undefined;
    }
    const m = metaRaw as Record<string, unknown>;
    const input = safeNumber(m.promptTokenCount) + safeNumber(m.cachedContentTokenCount);
    const output = safeNumber(m.candidatesTokenCount);
    if (input + output === 0) {
      return undefined;
    }
    return { provider: 'Gemini CLI', input, output };
  }

  // Custom local JSONL format: { "provider", "tokens" | "usage", "ts" }
  const providerName =
    typeof obj.provider === 'string' && obj.provider.trim().length > 0
      ? obj.provider.trim().slice(0, 32)
      : 'Custom AI';
  const tokField = obj.tokens ?? obj.usage;
  if (typeof tokField === 'number') {
    const total = safeNumber(tokField);
    if (total === 0) {
      return undefined;
    }
    return { provider: providerName, input: total, output: 0 };
  }
  if (typeof tokField === 'object' && tokField !== null) {
    const t = tokField as Record<string, unknown>;
    const input = safeNumber(t.input ?? t.input_tokens ?? t.prompt_tokens ?? t.promptTokenCount);
    const output = safeNumber(t.output ?? t.output_tokens ?? t.completion_tokens ?? t.candidatesTokenCount);
    const fallbackTotal = safeNumber(t.total ?? t.total_tokens);
    if (input + output > 0) {
      return { provider: providerName, input, output };
    }
    if (fallbackTotal > 0) {
      return { provider: providerName, input: fallbackTotal, output: 0 };
    }
  }
  return undefined;
}

function extractRelativeSourcePaths(
  rawLine: string,
  activeWorkspaceNorm: string | undefined,
  detectedCwdNorm: string | undefined
): string[] {
  const found = new Set<string>();
  FILE_PATH_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_PATH_TOKEN_RE.exec(rawLine)) !== null && found.size < 8) {
    let candidate = m[0].replace(/\\/g, '/');
    const ext = path.posix.extname(candidate).toLowerCase();
    if (!SUPPORTED_SOURCE_EXTENSIONS.has(ext)) {
      continue;
    }
    const baseRoot = activeWorkspaceNorm ?? detectedCwdNorm;
    if (baseRoot && candidate.startsWith(baseRoot.replace(/^\//, ''))) {
      candidate = candidate.slice(baseRoot.replace(/^\//, '').length).replace(/^\/+/, '');
    } else if (baseRoot && ('/' + candidate).startsWith(baseRoot + '/')) {
      candidate = ('/' + candidate).slice(baseRoot.length + 1);
    }
    // Skip obvious system/home paths that aren't workspace-relative
    if (candidate.startsWith('Users/') || candidate.startsWith('home/') || candidate.startsWith('node_modules/')) {
      continue;
    }
    found.add(candidate);
  }
  return Array.from(found);
}

async function streamIncrementalJsonl(
  target: LogFileTarget,
  stat: fs.Stats,
  prevCursor: FileCursor | undefined,
  store: TokenIndexStore,
  activeWorkspaceNorm: string | undefined,
  activeProjectKeys: Set<string>,
  activeProjectName: string | undefined
): Promise<FileCursor> {
  const startOffset =
    prevCursor && stat.size >= prevCursor.offset ? prevCursor.offset : 0;

  let detectedProject = prevCursor?.detectedProject ?? target.pathHintProject;
  let recentFiles = prevCursor?.recentFiles ? [...prevCursor.recentFiles] : [];
  let bytesConsumed = startOffset;

  await new Promise<void>((resolve) => {
    const stream = fs.createReadStream(target.filePath, {
      start: startOffset,
      highWaterMark: 64 * 1024,
    });

    let remainder: Buffer = Buffer.alloc(0);

    const processLineBuffer = (lineBuf: Buffer) => {
      const trimmed = lineBuf.toString('utf8').trim();
      if (!trimmed || trimmed[0] !== '{') {
        return;
      }
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      const cwdNorm = extractCwdCandidate(obj);
      if (cwdNorm) {
        detectedProject = `cwd:${cwdNorm}`;
      }

      const mentionedPaths = extractRelativeSourcePaths(
        trimmed,
        activeWorkspaceNorm,
        cwdNorm
      );
      if (mentionedPaths.length > 0) {
        recentFiles = mentionedPaths.slice(0, 6);
      }

      const usage = extractUsageForKind(target.kind, obj);
      if (!usage) {
        return;
      }

      const total = usage.input + usage.output;
      const eventDate = parseTimestamp(obj, stat.mtimeMs);
      const dateKey = formatLocalDateKey(eventDate);
      const hhmm = formatLocalTimeHHMM(eventDate);

      const bucket = ensureDailyBucket(store, dateKey);
      bucket.input += usage.input;
      bucket.output += usage.output;
      bucket.total += total;

      if (!bucket.firstUsed || hhmm < bucket.firstUsed) {
        bucket.firstUsed = hhmm;
      }
      if (!bucket.lastUsed || hhmm > bucket.lastUsed) {
        bucket.lastUsed = hhmm;
      }

      const prov = bucket.providers[usage.provider] ?? { input: 0, output: 0, total: 0 };
      prov.input += usage.input;
      prov.output += usage.output;
      prov.total += total;
      bucket.providers[usage.provider] = prov;

      // Record project attribution using canonical key (preferring cwd, fallback to pathHintProject)
      const primaryProjKey = detectedProject ?? target.pathHintProject;
      if (primaryProjKey) {
        bucket.projects[primaryProjKey] = (bucket.projects[primaryProjKey] ?? 0) + total;
      }

      // Attribute tokens to reverse-engineered modules when session matches active project or has known project name
      let projLabelForModules: string | undefined;
      if (
        primaryProjKey &&
        activeProjectName &&
        (activeProjectKeys.has(primaryProjKey) ||
          (target.pathHintProject && activeProjectKeys.has(target.pathHintProject)) ||
          isSubpathMatch(primaryProjKey, activeWorkspaceNorm))
      ) {
        projLabelForModules = activeProjectName;
      } else if (primaryProjKey?.startsWith('cwd:')) {
        projLabelForModules = path.posix.basename(primaryProjKey.slice(4));
      }

      if (projLabelForModules && recentFiles.length > 0) {
        const mods = Array.from(new Set(recentFiles.map((rel) => resolveModuleIdFromRelPath(rel))));
        const share = Math.max(1, Math.round(total / mods.length));
        for (const modId of mods) {
          const modKey = `${projLabelForModules}::${modId}`;
          bucket.moduleTokens[modKey] = (bucket.moduleTokens[modKey] ?? 0) + share;
        }
      }
    };

    stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      const combined = remainder.length > 0 ? Buffer.concat([remainder, buf]) : buf;
      let lineStart = 0;
      for (let i = 0; i < combined.length; i++) {
        if (combined[i] === 0x0a) {
          const lineSlice = combined.subarray(lineStart, i);
          processLineBuffer(lineSlice);
          bytesConsumed += i - lineStart + 1;
          lineStart = i + 1;
        }
      }
      remainder = combined.subarray(lineStart);
    });

    stream.on('end', () => {
      // If file ends without trailing newline, process final complete JSON line
      if (remainder.length > 0) {
        const text = remainder.toString('utf8').trim();
        if (text.startsWith('{') && text.endsWith('}')) {
          processLineBuffer(remainder);
          bytesConsumed += remainder.length;
        }
      }
      resolve();
    });

    stream.on('error', () => {
      resolve();
    });
  });

  return {
    offset: bytesConsumed,
    mtimeMs: stat.mtimeMs,
    detectedProject,
    recentFiles: recentFiles.slice(0, 4),
  };
}

function isSubpathMatch(projKey: string, workspaceNorm: string | undefined): boolean {
  if (!workspaceNorm || !projKey.startsWith('cwd:')) {
    return false;
  }
  const cwd = projKey.slice(4);
  return cwd === workspaceNorm || cwd.startsWith(workspaceNorm + '/');
}

function loadTokenIndex(storageDir: string): TokenIndexStore {
  const indexPath = path.join(storageDir, 'token-index.json');
  try {
    if (fs.existsSync(indexPath)) {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as TokenIndexStore;
      if (parsed && parsed.version === 1 && parsed.cursors && parsed.dailyData) {
        return parsed;
      }
    }
  } catch {
    // ignore corrupt index and rebuild cleanly
  }
  return { version: 1, cursors: {}, dailyData: {} };
}

function saveTokenIndex(storageDir: string, store: TokenIndexStore): void {
  try {
    fs.mkdirSync(storageDir, { recursive: true });
    // Prune daily buckets older than 90 days to guarantee tiny index size (< 15 MB memory budget)
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 90);
    const cutoffKey = formatLocalDateKey(cutoff);
    for (const dateKey of Object.keys(store.dailyData)) {
      if (dateKey < cutoffKey) {
        delete store.dailyData[dateKey];
      }
    }
    const indexPath = path.join(storageDir, 'token-index.json');
    fs.writeFileSync(indexPath, JSON.stringify(store), 'utf8');
  } catch {
    // non-fatal persistence error
  }
}

export async function scanLocalTokenLogs(
  workspaceRoot: string | undefined,
  globalStoragePath: string
): Promise<ScanSummary> {
  const home = os.homedir();
  const store = loadTokenIndex(globalStoragePath);

  const activeWorkspaceNorm = workspaceRoot ? normalizeFsPath(workspaceRoot) : undefined;
  const activeProjectName = workspaceRoot ? path.basename(path.resolve(workspaceRoot)) : undefined;
  const activeProjectKeys = new Set<string>();

  if (workspaceRoot && activeWorkspaceNorm) {
    activeProjectKeys.add(`cwd:${activeWorkspaceNorm}`);
    activeProjectKeys.add(`slug:${computeClaudeSlug(workspaceRoot)}`);
    activeProjectKeys.add(`hash:${computeGeminiHash(workspaceRoot)}`);
  }

  const allTargets: LogFileTarget[] = [
    ...collectJsonlFiles(path.join(home, '.claude', 'projects'), 'claude'),
    ...collectJsonlFiles(path.join(home, '.codex', 'sessions'), 'codex'),
    ...collectJsonlFiles(path.join(home, '.gemini', 'tmp'), 'gemini'),
    ...collectJsonlFiles(path.join(home, '.ai-token-usage', 'custom'), 'custom'),
  ];

  let storeDirty = false;

  for (const target of allTargets) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target.filePath);
    } catch {
      continue;
    }
    const prev = store.cursors[target.filePath];
    if (prev && stat.mtimeMs === prev.mtimeMs && stat.size === prev.offset) {
      continue;
    }

    const updatedCursor = await streamIncrementalJsonl(
      target,
      stat,
      prev,
      store,
      activeWorkspaceNorm,
      activeProjectKeys,
      activeProjectName
    );
    store.cursors[target.filePath] = updatedCursor;
    storeDirty = true;
  }

  if (storeDirty) {
    saveTokenIndex(globalStoragePath, store);
  }

  const now = new Date();
  const todayDate = formatLocalDateKey(now);
  const today: DailyBucket = store.dailyData[todayDate] ?? {
    input: 0,
    output: 0,
    total: 0,
    providers: {},
    projects: {},
    moduleTokens: {},
  };

  const sumProjectTokensForBucket = (bucket: DailyBucket | undefined): number => {
    if (!bucket || !activeWorkspaceNorm) {
      return 0;
    }
    let sum = 0;
    for (const [projKey, count] of Object.entries(bucket.projects)) {
      if (activeProjectKeys.has(projKey) || isSubpathMatch(projKey, activeWorkspaceNorm)) {
        sum += count;
      }
    }
    return sum;
  };

  const activeProjectTokensToday = sumProjectTokensForBucket(today);

  let weekTotal = 0;
  let monthTotal = 0;
  const last7Days: DaySummaryPoint[] = [];
  const last28Days: DaySummaryPoint[] = [];
  const activeProjectModuleTokens: Record<string, number> = {};

  for (let offset = 29; offset >= 0; offset--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    const key = formatLocalDateKey(d);
    const bucket = store.dailyData[key];
    const dayTotal = bucket?.total ?? 0;

    monthTotal += dayTotal;
    if (offset < 7) {
      weekTotal += dayTotal;
      last7Days.push({
        date: key,
        shortLabel: SHORT_WEEKDAYS[d.getDay()],
        total: dayTotal,
      });
    }
    if (offset < 28) {
      last28Days.push({
        date: key,
        shortLabel: SHORT_WEEKDAYS[d.getDay()],
        total: dayTotal,
      });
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

  return {
    todayDate,
    today,
    activeProjectTokensToday,
    activeProjectModuleTokens,
    weekTotal,
    monthTotal,
    last7Days,
    last28Days,
  };
}
