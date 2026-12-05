import * as fs from 'fs';
import * as path from 'path';

export type ModuleRole = 'Hub' | 'Entry' | 'Bridge' | 'Leaf';

export interface ArchModule {
  id: string;
  fileCount: number;
  inDegree: number;
  outDegree: number;
  role: ModuleRole;
}

export interface ArchEdge {
  from: string;
  to: string;
  weight: number;
}

export interface ArchitectureReport {
  projectName: string;
  workspaceRoot: string;
  source: 'Built-in' | 'Built-in + Graphify';
  totalFiles: number;
  totalModules: number;
  totalEdges: number;
  modules: ArchModule[];
  allModuleIds: string[];
  edges: ArchEdge[];
}

interface CachedFileEntry {
  mtimeMs: number;
  moduleId: string;
  imports: string[];
}

interface ArchIndexCache {
  version: number;
  workspaces: Record<string, Record<string, CachedFileEntry>>;
}

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'target',
  '__pycache__',
  '.venv',
  '.next',
  'coverage',
  'graphify-out',
]);

export const SUPPORTED_SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.cs',
  '.cpp',
  '.c',
  '.h',
]);

const CONTAINER_ROOTS = new Set(['src', 'lib', 'app', 'packages', 'crates', 'cmd', 'internal', 'pkg', 'modules']);
const MAX_SOURCE_FILES = 1500;
const MAX_HEADER_BYTES = 32 * 1024; // 32 KB

const INDEX_STEMS = new Set(['index', '__init__', 'mod']);

function stripKnownExt(filename: string): string {
  const ext = path.posix.extname(filename);
  if (ext && SUPPORTED_SOURCE_EXTENSIONS.has(ext.toLowerCase())) {
    return filename.slice(0, -ext.length);
  }
  return filename;
}

/**
 * Maps a workspace-relative POSIX file path to an architectural module ID
 * based on directory topology (e.g. `src/auth/login.ts` -> `auth`, `src/logScanner.ts` -> `logScanner`).
 */
export function resolveModuleIdFromRelPath(relPosixPath: string): string {
  const cleaned = relPosixPath.replace(/^(\.\/)+/, '').replace(/\\/g, '/');
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length === 0) {
    return 'root';
  }
  if (segments.length === 1) {
    return 'root';
  }
  const first = segments[0];

  // Handle JVM/Android convention: <module>/src/main/(java|kotlin)/<pkg>/<subpkg>/File.kt
  if (
    segments.length >= 6 &&
    segments[1] === 'src' &&
    (segments[2] === 'main' || segments[2] === 'test') &&
    (segments[3] === 'java' || segments[3] === 'kotlin')
  ) {
    const dirSegs = segments.slice(4, -1);
    if (dirSegs.length >= 2) {
      return dirSegs[dirSegs.length - 1];
    }
    return first;
  }

  if (CONTAINER_ROOTS.has(first)) {
    if (segments.length >= 3) {
      return segments[1];
    }
    // segments.length === 2, e.g. `src/logScanner.ts` or import target `src/logScanner`
    const stem = stripKnownExt(segments[1]);
    return INDEX_STEMS.has(stem) ? first : stem;
  }

  return first;
}

function readFirst32KB(filePath: string): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(MAX_HEADER_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, MAX_HEADER_BYTES, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function extractRawImports(ext: string, snippet: string): string[] {
  const specs = new Set<string>();

  if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
    const esRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    const reqRe = /(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = esRe.exec(snippet)) !== null) {
      specs.add(m[1]);
    }
    while ((m = reqRe.exec(snippet)) !== null) {
      specs.add(m[1]);
    }
  } else if (ext === '.py') {
    const fromRe = /^\s*from\s+([.\w]+)\s+import\b/gm;
    const impRe = /^\s*import\s+([\w.]+)/gm;
    let m: RegExpExecArray | null;
    while ((m = fromRe.exec(snippet)) !== null) {
      specs.add(m[1]);
    }
    while ((m = impRe.exec(snippet)) !== null) {
      specs.add(m[1]);
    }
  } else if (ext === '.go') {
    const singleRe = /^\s*import\s+(?:[\w.]+\s+)?"([^"]+)"/gm;
    const blockRe = /import\s*\(([\s\S]*?)\)/g;
    let m: RegExpExecArray | null;
    while ((m = singleRe.exec(snippet)) !== null) {
      specs.add(m[1]);
    }
    while ((m = blockRe.exec(snippet)) !== null) {
      const inner = m[1];
      const lineRe = /"([^"]+)"/g;
      let lm: RegExpExecArray | null;
      while ((lm = lineRe.exec(inner)) !== null) {
        specs.add(lm[1]);
      }
    }
  } else if (ext === '.rs') {
    const useRe = /\buse\s+((?:crate|super|self)(?:::\w+)+)/g;
    const modRe = /^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm;
    let m: RegExpExecArray | null;
    while ((m = useRe.exec(snippet)) !== null) {
      specs.add(m[1]);
    }
    while ((m = modRe.exec(snippet)) !== null) {
      specs.add(`mod::${m[1]}`);
    }
  } else if (ext === '.c' || ext === '.cpp' || ext === '.h') {
    const incRe = /^\s*#include\s+"([^"]+)"/gm;
    let m: RegExpExecArray | null;
    while ((m = incRe.exec(snippet)) !== null) {
      specs.add(m[1]);
    }
  } else if (ext === '.java' || ext === '.kt' || ext === '.cs') {
    const jvmRe = /^\s*(?:import|using)\s+([\w.]+)/gm;
    let m: RegExpExecArray | null;
    while ((m = jvmRe.exec(snippet)) !== null) {
      specs.add(m[1]);
    }
  }

  return Array.from(specs);
}

function resolveImportToModule(
  rawSpec: string,
  importerRelPosix: string,
  knownModules: Set<string>,
  shortNameMap: Map<string, string>
): string | undefined {
  const importerDir = path.posix.dirname(importerRelPosix);

  // 1. Relative JS/TS/C/C++ paths
  if (rawSpec.startsWith('./') || rawSpec.startsWith('../')) {
    const resolved = path.posix.normalize(path.posix.join(importerDir, rawSpec));
    if (resolved.startsWith('..')) {
      return undefined;
    }
    const candidate = resolveModuleIdFromRelPath(resolved);
    if (knownModules.has(candidate)) {
      return candidate;
    }
    const firstSeg = resolved.split('/')[0];
    return shortNameMap.get(firstSeg);
  }

  // 2. Common alias prefixes (@/foo, ~/foo, src/foo)
  if (rawSpec.startsWith('@/') || rawSpec.startsWith('~/')) {
    const tail = rawSpec.slice(2);
    const srcCandidate = resolveModuleIdFromRelPath(`src/${tail}`);
    if (knownModules.has(srcCandidate)) {
      return srcCandidate;
    }
    const rootCandidate = resolveModuleIdFromRelPath(tail);
    if (knownModules.has(rootCandidate)) {
      return rootCandidate;
    }
    const seg = tail.split('/')[0];
    return shortNameMap.get(seg);
  }

  // 3. Rust crate:: / super:: / mod::
  if (rawSpec.startsWith('crate::')) {
    const parts = rawSpec.split('::');
    if (parts[1]) {
      return shortNameMap.get(parts[1]);
    }
  } else if (rawSpec.startsWith('super::')) {
    const parentDir = path.posix.dirname(importerDir);
    if (parentDir && parentDir !== '.') {
      const candidate = resolveModuleIdFromRelPath(`${parentDir}/x`);
      if (knownModules.has(candidate)) {
        return candidate;
      }
    }
  } else if (rawSpec.startsWith('mod::')) {
    const modName = rawSpec.slice(5);
    const joined = path.posix.join(importerDir, modName, 'mod.rs');
    const candidate = resolveModuleIdFromRelPath(joined);
    if (knownModules.has(candidate)) {
      return candidate;
    }
    return shortNameMap.get(modName);
  }

  // 4. Python relative imports (.foo, ..bar)
  if (rawSpec.startsWith('.')) {
    let dots = 0;
    while (dots < rawSpec.length && rawSpec[dots] === '.') {
      dots++;
    }
    let baseDir = importerDir;
    for (let i = 1; i < dots; i++) {
      baseDir = path.posix.dirname(baseDir);
    }
    const rest = rawSpec.slice(dots).replace(/\./g, '/');
    const joined = rest ? path.posix.join(baseDir, rest, 'x.py') : `${baseDir}/x.py`;
    const candidate = resolveModuleIdFromRelPath(joined);
    if (knownModules.has(candidate)) {
      return candidate;
    }
  }

  // 5. Dotted or slash-separated internal package references (Python, Go, Java/Kotlin, TS baseUrl)
  const normalized = rawSpec.replace(/\./g, '/');
  if (knownModules.has(normalized)) {
    return normalized;
  }
  const parts = normalized.split('/').filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    const hit = shortNameMap.get(parts[i]);
    if (hit) {
      return hit;
    }
  }

  return undefined;
}

function classifyRole(inDegree: number, outDegree: number): ModuleRole {
  if (inDegree >= 2 && inDegree >= outDegree) {
    return 'Hub';
  }
  if (outDegree >= 2 && inDegree === 0) {
    return 'Entry';
  }
  if (inDegree > 0 && outDegree > 0) {
    return 'Bridge';
  }
  return 'Leaf';
}

function walkSourceFiles(workspaceRoot: string): { relPosix: string; absPath: string; mtimeMs: number; ext: string }[] {
  const results: { relPosix: string; absPath: string; mtimeMs: number; ext: string }[] = [];
  const stack: string[] = [workspaceRoot];

  while (stack.length > 0 && results.length < MAX_SOURCE_FILES) {
    const currentDir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }
    // Sort deterministically so hard cap produces consistent module discovery
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (let i = entries.length - 1; i >= 0; i--) {
      if (results.length >= MAX_SOURCE_FILES) {
        break;
      }
      const entry = entries[i];
      if (entry.name.startsWith('.') && entry.name !== '.github') {
        if (EXCLUDED_DIRS.has(entry.name) || entry.isDirectory()) {
          continue;
        }
      }
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) {
          stack.push(path.join(currentDir, entry.name));
        }
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (SUPPORTED_SOURCE_EXTENSIONS.has(ext)) {
          const absPath = path.join(currentDir, entry.name);
          try {
            const st = fs.statSync(absPath);
            const relPosix = path.relative(workspaceRoot, absPath).split(path.sep).join('/');
            results.push({ relPosix, absPath, mtimeMs: st.mtimeMs, ext });
          } catch {
            // skip unreadable file
          }
        }
      }
    }
  }

  return results;
}

function loadArchCache(storageDir: string): ArchIndexCache {
  const cachePath = path.join(storageDir, 'arch-index.json');
  try {
    if (fs.existsSync(cachePath)) {
      const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as ArchIndexCache;
      if (raw && raw.version === 1 && raw.workspaces) {
        return raw;
      }
    }
  } catch {
    // ignore corrupt cache
  }
  return { version: 1, workspaces: {} };
}

function saveArchCache(storageDir: string, cache: ArchIndexCache): void {
  try {
    fs.mkdirSync(storageDir, { recursive: true });
    const cachePath = path.join(storageDir, 'arch-index.json');
    fs.writeFileSync(cachePath, JSON.stringify(cache), 'utf8');
  } catch {
    // non-fatal persistence failure
  }
}

export function analyzeWorkspaceArchitecture(
  workspaceRoot: string | undefined,
  globalStoragePath: string
): ArchitectureReport | undefined {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
    return undefined;
  }

  const normalizedRoot = path.resolve(workspaceRoot);
  const projectName = path.basename(normalizedRoot);
  const cache = loadArchCache(globalStoragePath);
  const prevFiles = cache.workspaces[normalizedRoot] ?? {};
  const nextFiles: Record<string, CachedFileEntry> = {};
  let cacheDirty = false;

  const discovered = walkSourceFiles(normalizedRoot);
  const moduleCounts = new Map<string, number>();

  for (const file of discovered) {
    const cached = prevFiles[file.relPosix];
    let entry: CachedFileEntry;
    if (cached && cached.mtimeMs === file.mtimeMs) {
      entry = cached;
    } else {
      const snippet = readFirst32KB(file.absPath);
      const imports = extractRawImports(file.ext, snippet);
      const moduleId = resolveModuleIdFromRelPath(file.relPosix);
      entry = { mtimeMs: file.mtimeMs, moduleId, imports };
      cacheDirty = true;
    }
    nextFiles[file.relPosix] = entry;
    moduleCounts.set(entry.moduleId, (moduleCounts.get(entry.moduleId) ?? 0) + 1);
  }

  if (Object.keys(prevFiles).length !== Object.keys(nextFiles).length) {
    cacheDirty = true;
  }
  if (cacheDirty) {
    cache.workspaces[normalizedRoot] = nextFiles;
    saveArchCache(globalStoragePath, cache);
  }

  const knownModules = new Set<string>(moduleCounts.keys());
  const shortNameMap = new Map<string, string>();
  for (const modId of knownModules) {
    shortNameMap.set(modId, modId);
    const tail = modId.includes('/') ? modId.split('/').pop()! : modId;
    if (!shortNameMap.has(tail)) {
      shortNameMap.set(tail, modId);
    }
  }

  const edgeWeights = new Map<string, number>();
  for (const [relPosix, entry] of Object.entries(nextFiles)) {
    for (const rawImp of entry.imports) {
      const targetMod = resolveImportToModule(rawImp, relPosix, knownModules, shortNameMap);
      if (targetMod && targetMod !== entry.moduleId) {
        const key = `${entry.moduleId}:::${targetMod}`;
        edgeWeights.set(key, (edgeWeights.get(key) ?? 0) + 1);
      }
    }
  }

  // Optional Graphify local enrichment (<workspaceRoot>/graphify-out/graph.json)
  const graphifyPath = path.join(normalizedRoot, 'graphify-out', 'graph.json');
  const hasGraphify = fs.existsSync(graphifyPath);
  if (hasGraphify) {
    try {
      const gRaw = JSON.parse(fs.readFileSync(graphifyPath, 'utf8')) as {
        edges?: Array<{ source?: string; target?: string; from?: string; to?: string }>;
        links?: Array<{ source?: string; target?: string; from?: string; to?: string }>;
      };
      const gEdges = gRaw.edges ?? gRaw.links ?? [];
      for (const ge of gEdges) {
        const sRaw = ge.from ?? ge.source;
        const tRaw = ge.to ?? ge.target;
        if (typeof sRaw === 'string' && typeof tRaw === 'string') {
          const sMod = knownModules.has(sRaw) ? sRaw : resolveModuleIdFromRelPath(sRaw);
          const tMod = knownModules.has(tRaw) ? tRaw : resolveModuleIdFromRelPath(tRaw);
          if (knownModules.has(sMod) && knownModules.has(tMod) && sMod !== tMod) {
            const key = `${sMod}:::${tMod}`;
            if (!edgeWeights.has(key)) {
              edgeWeights.set(key, 1);
            }
          }
        }
      }
    } catch {
      // Keep source label 'Built-in + Graphify' even if optional JSON schema differs
    }
  }

  const inDeg = new Map<string, number>();
  const outDeg = new Map<string, number>();
  const allEdges: ArchEdge[] = [];

  for (const [key, weight] of edgeWeights.entries()) {
    const [from, to] = key.split(':::');
    allEdges.push({ from, to, weight });
    outDeg.set(from, (outDeg.get(from) ?? 0) + 1);
    inDeg.set(to, (inDeg.get(to) ?? 0) + 1);
  }

  const allModules: ArchModule[] = Array.from(moduleCounts.entries()).map(([id, fileCount]) => {
    const iDeg = inDeg.get(id) ?? 0;
    const oDeg = outDeg.get(id) ?? 0;
    return {
      id,
      fileCount,
      inDegree: iDeg,
      outDegree: oDeg,
      role: classifyRole(iDeg, oDeg),
    };
  });

  // Sort by connectivity (inDegree + outDegree) then file count, cap top 10 for graph display
  allModules.sort((a, b) => {
    const degDiff = b.inDegree + b.outDegree - (a.inDegree + a.outDegree);
    if (degDiff !== 0) {
      return degDiff;
    }
    return b.fileCount - a.fileCount;
  });

  const topModules = allModules.slice(0, 10);
  const topIds = new Set(topModules.map((m) => m.id));
  const visibleEdges = allEdges
    .filter((e) => topIds.has(e.from) && topIds.has(e.to))
    .sort((a, b) => b.weight - a.weight);

  return {
    projectName,
    workspaceRoot: normalizedRoot,
    source: hasGraphify ? 'Built-in + Graphify' : 'Built-in',
    totalFiles: discovered.length,
    totalModules: allModules.length,
    totalEdges: allEdges.length,
    modules: topModules,
    allModuleIds: allModules.map((m) => m.id),
    edges: visibleEdges,
  };
}
