#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  OPENAI_AUDIO_DEPRECATIONS,
  daysUntilShutdown,
  scanSourceForAudioDeprecations,
} from './deprecations.ts';
import type { AudioDeprecationFinding } from './types.ts';

const SCANNABLE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rb', '.php', '.java', '.cs', '.rs',
  '.json', '.yaml', '.yml', '.toml', '.env', '.md',
]);

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__']);

function walkFiles(targetPath: string, out: string[] = []): string[] {
  const st = statSync(targetPath);
  if (st.isFile()) {
    out.push(targetPath);
    return out;
  }
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(targetPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile() && SCANNABLE_EXTS.has(extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

function printUsage(): void {
  console.log(`openai-audio-adapter CLI (zero-dependency Node 22)

Usage:
  openai-audio-check list-deprecations [--json]
  openai-audio-check check-models <file-or-dir> [--json]
`);
}

export async function runCli(argv: string[]): Promise<number> {
  const cmd = argv[0];
  const rest = argv.slice(1);
  const asJson = rest.includes('--json');

  if (!cmd || cmd === '--help' || cmd === '-h') {
    printUsage();
    return 0;
  }

  if (cmd === 'list-deprecations') {
    const now = new Date();
    const rows = OPENAI_AUDIO_DEPRECATIONS.map((entry) => ({
      ...entry,
      ...daysUntilShutdown(entry, now),
    }));
    if (asJson) {
      console.log(JSON.stringify(rows, null, 2));
    } else {
      console.log('OpenAI Q1 2027 Audio API Deprecations:');
      for (const r of rows) {
        console.log(`  - ${r.id} [${r.category}] shutdown=${r.shutdownDate} (${r.daysRemaining}d, ${r.urgency})`);
      }
    }
    return 0;
  }

  if (cmd === 'check-models') {
    const target = rest.find((a) => !a.startsWith('--'));
    if (!target) {
      console.error('Provide a <file-or-dir> path to scan.');
      return 2;
    }
    const files = walkFiles(target);
    const findings: AudioDeprecationFinding[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      findings.push(...scanSourceForAudioDeprecations(content, file));
    }

    if (asJson) {
      console.log(JSON.stringify({ target, filesScanned: files.length, findings }, null, 2));
    } else {
      console.log(`Scanned ${files.length} file(s); found ${findings.length} deprecated OpenAI audio reference(s).`);
      for (const f of findings) {
        console.log(`  - ${f.file}:${f.line}:${f.column} [${f.entry.shutdownDate}] ${f.match}`);
        console.log(`    ${f.snippet}`);
      }
    }
    return 0;
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
