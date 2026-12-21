#!/usr/bin/env node
/**
 * Zero-dependency token drift checker for superhypersource product repositories.
 *
 * Compares downstream static token files against compiled artifacts in
 * .github/packages/tokens/dist/.
 *
 * Usage:
 *   node scripts/check-token-drift.mjs --dist-dir <path> --repo-dir <path> --map <distRel>:<localRel> [...]
 *   MAPPINGS="tokens.css:design/tokens/tokens.css\n..." node scripts/check-token-drift.mjs --dist-dir <path> --repo-dir <path>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function parseMappings(rawMappings) {
  const entries = [];
  const lines = Array.isArray(rawMappings)
    ? rawMappings
    : String(rawMappings || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));

  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0 || colonIdx === line.length - 1) {
      throw new Error(`Invalid token mapping "${line}". Expected "<dist_rel_path>:<local_rel_path>".`);
    }
    const distRel = line.slice(0, colonIdx).trim();
    const localRel = line.slice(colonIdx + 1).trim();
    if (path.isAbsolute(distRel) || path.isAbsolute(localRel) || distRel.includes('..') || localRel.includes('..')) {
      throw new Error(`Unsafe token mapping path in "${line}". Paths must be relative without "..".`);
    }
    entries.push({ distRel, localRel });
  }

  if (entries.length === 0) {
    throw new Error('No token mappings provided.');
  }

  return entries;
}

export function checkTokenDrift({ distDir, repoDir, mappings }) {
  const parsed = parseMappings(mappings);
  const drifted = [];

  for (const { distRel, localRel } of parsed) {
    const upstreamPath = path.resolve(distDir, distRel);
    const localPath = path.resolve(repoDir, localRel);

    if (!fs.existsSync(upstreamPath)) {
      drifted.push({
        distRel,
        localRel,
        reason: `Missing upstream compiled artifact: ${distRel}`,
      });
      continue;
    }

    if (!fs.existsSync(localPath)) {
      drifted.push({
        distRel,
        localRel,
        reason: `Missing downstream token file: ${localRel}`,
      });
      continue;
    }

    const upstreamContent = fs.readFileSync(upstreamPath, 'utf8');
    const localContent = fs.readFileSync(localPath, 'utf8');
    if (upstreamContent !== localContent) {
      drifted.push({
        distRel,
        localRel,
        reason: `Content diverged between packages/tokens/dist/${distRel} and ${localRel}`,
      });
    }
  }

  return {
    ok: drifted.length === 0,
    checkedCount: parsed.length,
    drifted,
  };
}

function parseArgs(argv) {
  const args = { distDir: '', repoDir: process.cwd(), maps: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dist-dir' && argv[i + 1]) {
      args.distDir = argv[++i];
    } else if (token === '--repo-dir' && argv[i + 1]) {
      args.repoDir = argv[++i];
    } else if (token === '--map' && argv[i + 1]) {
      args.maps.push(argv[++i]);
    }
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const defaultDistDir = path.resolve(__dirname, '..', 'packages', 'tokens', 'dist');
  const cli = parseArgs(process.argv.slice(2));
  const distDir = cli.distDir || process.env.TOKENS_DIST_DIR || defaultDistDir;
  const repoDir = cli.repoDir || process.env.REPO_DIR || process.cwd();
  const mappings = cli.maps.length > 0 ? cli.maps : process.env.TOKEN_MAPPINGS || '';

  try {
    const result = checkTokenDrift({ distDir, repoDir, mappings });
    if (!result.ok) {
      console.error(`[check-token-drift] FAILED — ${result.drifted.length} drifted token file(s):`);
      for (const item of result.drifted) {
        console.error(`  - ${item.reason}`);
      }
      process.exit(1);
    }
    console.log(`[check-token-drift] OK — ${result.checkedCount} synced token file(s) match upstream dist.`);
  } catch (error) {
    console.error(`[check-token-drift] Error: ${error.message}`);
    process.exit(1);
  }
}
