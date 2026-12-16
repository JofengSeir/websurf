#!/usr/bin/env node
/**
 * 从 `test/vmt-full/materials/**`（官方 CS:S VMT 集）构建全量 `src/materials/vmts-fallback.json`，
 * 同时保留现有 `vmts-fallback.json` 中官方集未收录的社区/CS:GO 条目。
 *
 * 用法：
 *   node src/scripts/tools/build-vmts-fallback.mjs
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const VMT_ROOT = join(ROOT, 'test', 'vmt-full', 'materials');
const OUT = join(ROOT, 'src', 'materials', 'vmts-fallback.json');

if (!existsSync(VMT_ROOT)) {
  throw new Error(`未找到官方 VMT 目录: ${VMT_ROOT}`);
}

function minifyVmt(text) {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '"') {
          inQuotes = !inQuotes;
        } else if (!inQuotes && line[i] === '/' && line[i + 1] === '/') {
          return line.slice(0, i).trim();
        }
      }
      return line.trim();
    })
    .filter(Boolean)
    .join('\n');
}

const map = new Map();
function walk(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      walk(full);
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.vmt')) {
      const key = relative(VMT_ROOT, full)
        .replace(/\\/g, '/')
        .toLowerCase()
        .replace(/\.vmt$/, '');
      map.set(key, minifyVmt(readFileSync(full, 'utf8')));
    }
  }
}
walk(VMT_ROOT);

let preservedLegacy = 0;
if (existsSync(OUT)) {
  const prev = JSON.parse(readFileSync(OUT, 'utf8'));
  for (const [k, v] of Object.entries(prev)) {
    const norm = k.replace(/\\/g, '/').toLowerCase().replace(/^materials\//, '').replace(/\.vmt$/, '');
    if (!map.has(norm)) {
      map.set(norm, minifyVmt(String(v)));
      preservedLegacy++;
    }
  }
}

const sorted = {};
for (const k of [...map.keys()].sort()) {
  sorted[k] = map.get(k);
}

const json = JSON.stringify(sorted) + '\n';
writeFileSync(OUT, json, 'utf8');
const gz = gzipSync(json, { level: 9 });
console.log(
  `[vmts] 完成: ${relative(ROOT, OUT)} (总条数=${map.size}, 保留非CS:S旧条目=${preservedLegacy}, ` +
  `原始=${(json.length / 1024).toFixed(1)} KB, gzip=${(gz.length / 1024).toFixed(1)} KB)`,
);
