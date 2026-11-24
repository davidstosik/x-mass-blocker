import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, rm } from "node:fs/promises";
import { CliError } from "./errors.js";
import { parseLog } from "./results.js";
import { withStateLock } from "./state-lock.js";
import { isUserId } from "./user-id.js";

const IDENTITY_FIELDS = ["accountId", "username", "status", "list", "at", "actionId", "action"];

function rowIdentity(entry) {
  return Object.fromEntries(IDENTITY_FIELDS.filter((key) => Object.hasOwn(entry, key))
    .map((key) => [key, entry[key]]));
}

function addToSet(index, key, value) {
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(value);
}

async function readMappings(file) {
  if (file === undefined) return [];
  const mappings = JSON.parse(await readFile(file, "utf8"));
  if (!Array.isArray(mappings) || mappings.some((mapping) =>
    !Number.isSafeInteger(mapping?.line) || mapping.line < 1 ||
    !mapping.row || typeof mapping.row.username !== "string" ||
    typeof mapping.row.status !== "string" || !isUserId(mapping.userId))) {
    throw new CliError("--mapping must contain an array of {line, row, userId} entries with decimal string IDs.");
  }
  return mappings;
}

async function readCandidates(file) {
  const candidates = new Map();
  if (file === undefined) return candidates;
  const feed = JSON.parse(await readFile(file, "utf8"));
  if (!Array.isArray(feed?.accounts)) throw new CliError("--feed must contain an accounts array.");
  for (const account of feed.accounts) {
    if (typeof account?.username === "string" && isUserId(account.id)) {
      addToSet(candidates, account.username.toLowerCase(), account.id);
    }
  }
  return candidates;
}

function readRows(bytes) {
  const rows = new Map();
  let start = 0;
  for (let line = 1; start < bytes.length; line++) {
    const newline = bytes.indexOf(10, start);
    const end = newline === -1 ? bytes.length : newline;
    const [entry] = parseLog(bytes.toString("utf8", start, end));
    if (entry) rows.set(line, { entry, identity: rowIdentity(entry), end });
    start = end + 1;
  }
  return rows;
}

function actionKey(entry) {
  if (entry.status === "mismatch" || !isUserId(entry.accountId) ||
      typeof entry.list !== "string" || !entry.list ||
      typeof entry.actionId !== "string" || !entry.actionId) return;
  return JSON.stringify([entry.accountId, entry.list, entry.actionId]);
}

function actionKind(entry) {
  if (entry.status === "blocked" || entry.status === "already_blocked") return "block";
  if (entry.status === "unblocked" || entry.status === "not_blocked") return "unblock";
  return entry.action;
}

function planUpgrade(bytes, mappings, candidates) {
  const rows = readRows(bytes);
  const mapped = new Map();
  const actions = new Map();
  const backfills = [];
  const unresolved = [];
  const conflicts = [];
  for (const { line, row, userId } of mappings) {
    const target = rows.get(line);
    if (!target || Object.keys(row).length !== Object.keys(target.identity).length ||
        Object.keys(target.identity).some((key) => !Object.hasOwn(row, key) || row[key] !== target.identity[key])) {
      conflicts.push({ line, row, userId, reason: "mapping does not match the journal row" });
    } else if (target.entry.status === "mismatch") {
      conflicts.push({ line, row, userId, reason: "mapping targets a mismatch row" });
    } else {
      addToSet(mapped, line, userId);
    }
  }

  for (const [line, row] of rows) {
    const key = actionKey(row.entry);
    if (key === undefined) continue;
    if (!actions.has(key)) actions.set(key, { ids: new Set(), usernames: new Set(), kinds: new Set() });
    const action = actions.get(key);
    action.usernames.add(row.entry.username.toLowerCase());
    const kind = actionKind(row.entry);
    if (kind !== undefined) action.kinds.add(kind);
    if (isUserId(row.entry.userId)) action.ids.add(row.entry.userId);
    for (const id of mapped.get(line) ?? []) action.ids.add(id);
  }

  const chunks = [];
  let start = 0;
  for (const [line, { entry, identity, end }] of rows) {
    const target = { line, row: identity };
    const action = actions.get(actionKey(entry));
    const ids = new Set([...action?.ids ?? [], ...mapped.get(line) ?? []]);
    if (isUserId(entry.userId)) ids.add(entry.userId);
    const candidateIds = [...candidates.get(entry.username.toLowerCase()) ?? []];
    if (ids.size > 1 || action?.usernames.size > 1 || action?.kinds.size > 1) {
      conflicts.push({ ...target, userIds: [...ids], reason: "conflicting historical evidence" });
    } else if (isUserId(entry.userId)) {
      continue;
    } else if (Object.hasOwn(entry, "userId")) {
      conflicts.push({ ...target, reason: "invalid existing userId" });
    } else if (entry.status === "mismatch" || ids.size === 0) {
      unresolved.push({ ...target, candidateIds });
    } else {
      const [userId] = ids;
      backfills.push({ ...target, userId });
      // Insert before the closing brace to preserve every original byte, including
      // unrelated JSON values whose numeric precision JSON.parse could lose.
      const closingBrace = bytes.lastIndexOf(125, end - 1);
      chunks.push(bytes.subarray(start, closingBrace), Buffer.from(`,"userId":"${userId}"`));
      start = closingBrace;
    }
  }
  chunks.push(bytes.subarray(start));
  return { backfills, unresolved, conflicts, upgraded: Buffer.concat(chunks) };
}

async function writeStaged(file, bytes, mode) {
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function replaceJournal(file, original, upgraded, mode) {
  const backup = `${file}.backup-${randomUUID()}`;
  const backupStage = `${backup}.tmp`;
  const journalStage = `${backup}.upgrade.tmp`;
  try {
    await writeStaged(backupStage, original, 0o600);
    await writeStaged(journalStage, upgraded, mode);
    await rename(backupStage, backup);
    await rename(journalStage, file);
    return backup;
  } finally {
    await rm(backupStage, { force: true });
    await rm(journalStage, { force: true });
  }
}

export async function upgradeLog(paths, { apply, mapping, feed }) {
  const mappings = await readMappings(mapping);
  const candidates = await readCandidates(feed);
  const inspect = async () => {
    const stat = await lstat(paths.results);
    if (!stat.isFile()) throw new CliError(`Expected a regular results journal at ${paths.results}.`);
    const original = await readFile(paths.results);
    const { upgraded, ...report } = planUpgrade(original, mappings, candidates);
    const backup = apply && report.backfills.length
      ? await replaceJournal(paths.results, original, upgraded, stat.mode & 0o777)
      : null;
    return { mode: apply ? "apply" : "preview", backup, ...report };
  };
  return apply ? withStateLock(paths.dir, inspect) : inspect();
}
