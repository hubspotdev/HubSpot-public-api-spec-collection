#!/usr/bin/env node
/**
 * One-shot backfill: for every API whose state has boundVersion !== latestVersion
 * (and has a groupingCollectionUid + apiFolderId), create a "{version} [latest]"
 * subfolder, populate it from the spec, and move the [latest] label off the old
 * version folder — exactly what the ongoing sync does on a version roll.
 *
 * Usage:
 *   node .postman/backfill-version-folders.mjs --plan
 *   node .postman/backfill-version-folders.mjs --apply
 *
 * Env: POSTMAN_API_KEY, POSTMAN_WORKSPACE_ID (optional, falls back to state file)
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { loadState, saveState } from './lib/state.mjs';
import {
  createPostmanClient,
  getCollection,
  createCollectionFolder,
  updateCollectionFolder,
  generateCollection,
  createCollectionRequest,
  deleteCollection,
  folderIdFrom,
  pollTask,
} from './lib/postman.mjs';
import { versionFolderName } from './lib/naming.mjs';
import { versionTokenOf } from './lib/select.mjs';
import { toCreatePayload, newRequests } from './lib/collection-merge.mjs';

const args = parseArgs(process.argv.slice(2));
const mode = args.apply ? 'apply' : 'plan';

if (mode === 'apply' && !args.pmak) {
  process.stderr.write('POSTMAN_API_KEY is required for --apply.\n');
  process.exit(2);
}

const state = loadState(args.state);
const client = createPostmanClient({
  apiKey: args.pmak || 'offline-plan',
  baseUrl: process.env.POSTMAN_API_BASE,
  dryRun: mode !== 'apply',
});

const rollApiLevelFolders = loadRollApiLevelFolders(args.config, args.repo);

// ── Collect candidates ───────────────────────────────────────────────────────

const candidates = [];
for (const [key, entry] of Object.entries(state.apis ?? {})) {
  const p = entry.postman ?? {};
  const latestVersion = entry.latestVersion;
  const boundVersion = p.boundVersion;

  if (!latestVersion || boundVersion === latestVersion) continue;
  if (!p.groupingCollectionUid || !p.apiFolderId) continue;

  const isVersionLayout = p.bindingLevel === 'version';
  const isApiLayout = p.bindingLevel === 'api';

  if (!isVersionLayout && !(isApiLayout && rollApiLevelFolders)) continue;

  candidates.push({ key, entry });
}

process.stderr.write(
  `\n${'='.repeat(60)}\nBackfill version folders: ${mode.toUpperCase()}\n` +
    `rollApiLevelFolders: ${rollApiLevelFolders}\n` +
    `candidates: ${candidates.length}\n` +
    `${'='.repeat(60)}\n\n`
);

if (candidates.length === 0) {
  process.stderr.write('Nothing to backfill.\n');
  process.exit(0);
}

// ── Process each candidate ───────────────────────────────────────────────────

const results = [];

for (const { key, entry } of candidates) {
  const p = entry.postman;
  const version = entry.latestVersion;
  const latestName = versionFolderName(version, 'latest');

  if (mode === 'plan') {
    results.push({ key, status: 'planned', note: `would add '${latestName}' under '${p.apiFolderName}' and move [latest] label` });
    process.stderr.write(`  PLAN  ${key}: ${latestName}\n`);
    continue;
  }

  try {
    const doc = await getCollection(client, p.groupingCollectionUid);
    const apiFolder = findFolderById(doc?.collection?.item ?? [], p.apiFolderId);
    if (!apiFolder) {
      results.push({ key, status: 'error', error: 'API folder not found in collection' });
      process.stderr.write(`  ERROR ${key}: API folder not found\n`);
      continue;
    }

    const filled = await ensureVersionFolder(p.groupingCollectionUid, apiFolder, version, p.specId, key);

    // Move the [latest] label off sibling folders.
    for (const f of subfolders(apiFolder)) {
      if (f.id === filled.folderId || !/\[latest\]/i.test(f.name)) continue;
      const stripped = f.name.replace(/\s*\[latest\]\s*/i, ' ').trim();
      await updateCollectionFolder(client, p.groupingCollectionUid, f.id, { name: stripped }).catch((e) =>
        process.stderr.write(`  WARN  ${key}: could not relabel '${f.name}': ${e.message}\n`)
      );
    }

    // Ensure the new folder has the [latest] label.
    if (!/\[latest\]/i.test(filled.folderName)) {
      await updateCollectionFolder(client, p.groupingCollectionUid, filled.folderId, { name: latestName })
        .then(() => { filled.folderName = latestName; })
        .catch((e) => process.stderr.write(`  WARN  ${key}: could not label '${filled.folderName}' as latest: ${e.message}\n`));
    }

    // Update state.
    p.versionFolderId = filled.folderId;
    p.versionFolderName = filled.folderName;
    p.bindingLevel = 'version';
    p.boundVersion = version;

    const result = { key, status: filled.created ? 'created' : 'reused', versionFolder: filled.folderName, added: filled.added };
    results.push(result);
    process.stderr.write(`  OK    ${key}: ${filled.folderName} (${filled.created ? 'created' : 'reused'}, ${filled.added} endpoint(s) added)\n`);
  } catch (err) {
    results.push({ key, status: 'error', error: err.message });
    process.stderr.write(`  ERROR ${key}: ${err.message}\n`);
  }
}

if (mode === 'apply') saveState(args.state, state);

// ── Summary ──────────────────────────────────────────────────────────────────

const counts = {};
for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
const totalAdded = results.reduce((n, r) => n + (r.added ?? 0), 0);

process.stderr.write(
  `\n${mode.toUpperCase()} summary\n` +
    `  candidates: ${candidates.length}\n` +
    `  ${Object.entries(counts).map(([s, n]) => `${s}: ${n}`).join('  ')}\n` +
    `  endpoints added: ${totalAdded}\n`
);
process.stdout.write(JSON.stringify({ mode, results }, null, 2) + '\n');
if (results.some((r) => r.status === 'error')) process.exitCode = 1;

// ── Helpers ──────────────────────────────────────────────────────────────────

async function ensureVersionFolder(collectionUid, apiFolder, version, specId, key) {
  let folder = subfolders(apiFolder).find((f) => versionTokenOf(f.name) === version) ?? null;
  let created = false;
  if (!folder) {
    const name = versionFolderName(version, 'latest');
    const res = await createCollectionFolder(client, collectionUid, name, apiFolder.id);
    const id = folderIdFrom(res);
    if (!id) throw new Error(`could not resolve id of new folder '${name}'`);
    folder = { id, name, item: [] };
    created = true;
  }

  const added = await withGenerated(specId, key, async (genItems) =>
    created
      ? copyItemsInto(collectionUid, folder.id, genItems)
      : addMissing(collectionUid, folder.id, genItems, folder.item ?? [])
  );
  return { folderId: folder.id, folderName: folder.name, created, added };
}

async function withGenerated(specId, key, fn) {
  const gen = await pollTask(client, await generateCollection(client, specId, `__tmp ${key}`));
  const tmpUid = generatedCollectionUid(gen);
  if (!tmpUid) throw new Error('could not resolve generated collection id');
  try {
    const genDoc = await getCollection(client, tmpUid);
    return await fn(genDoc?.collection?.item ?? []);
  } finally {
    await deleteCollection(client, tmpUid).catch(() => {});
  }
}

async function copyItemsInto(collectionUid, parentFolderId, items) {
  let count = 0;
  for (const node of items ?? []) {
    if (Array.isArray(node.item)) {
      const folder = await createCollectionFolder(client, collectionUid, node.name, parentFolderId);
      const childId = folderIdFrom(folder);
      if (!childId) throw new Error(`could not resolve id of new folder '${node.name}'`);
      count += await copyItemsInto(collectionUid, childId, node.item);
    } else if (node.request) {
      await createCollectionRequest(client, collectionUid, parentFolderId, toCreatePayload(node.name, node.request));
      count += 1;
    }
  }
  return count;
}

async function addMissing(collectionUid, folderId, genItems, existingItems) {
  let n = 0;
  for (const r of newRequests(genItems, existingItems)) {
    await createCollectionRequest(client, collectionUid, folderId, toCreatePayload(r.name, r.request));
    n += 1;
  }
  return n;
}

function generatedCollectionUid(gen) {
  return (
    gen?.details?.resources?.[0]?.id ??
    gen?.collection?.uid ??
    gen?.collection?.id ??
    gen?.result?.collection?.uid ??
    gen?.model_id ??
    gen?.id ??
    null
  );
}

function subfolders(node) {
  return (node?.item ?? []).filter((n) => Array.isArray(n.item));
}

function findFolderById(items, id) {
  for (const node of items ?? []) {
    if (!Array.isArray(node.item)) continue;
    if (node.id === id || node.uid === id || String(node.uid ?? '').endsWith(`-${id}`)) return node;
    const nested = findFolderById(node.item, id);
    if (nested) return nested;
  }
  return null;
}

function loadRollApiLevelFolders(explicit, repo) {
  const candidates = [
    explicit,
    join(repo, '.postman', 'sync-config.json'),
    join(repo, 'sync-config.json'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return JSON.parse(readFileSync(p, 'utf8')).rollApiLevelFolders === true;
      } catch {}
    }
  }
  return false;
}

function parseArgs(argv) {
  const get = (flag) => {
    const eq = argv.find((a) => a.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const i = argv.indexOf(flag);
    return i !== -1 ? argv[i + 1] : undefined;
  };
  return {
    apply: argv.includes('--apply'),
    repo: get('--repo') || process.env.HUBSPOT_REPO_PATH || '.',
    state: get('--state') || process.env.STATE_PATH || './.postman/migration-state.json',
    pmak: get('--pmak') || process.env.POSTMAN_API_KEY,
    config: get('--config') || process.env.SYNC_CONFIG || null,
  };
}
