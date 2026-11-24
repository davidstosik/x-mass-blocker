import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ResultLog } from "../src/results.js";
import { withStateLock } from "../src/state-lock.js";

const cli = fileURLToPath(new URL("../bin/x-mass-blocker.js", import.meta.url));
const exec = promisify(execFile);
const userId = "9007199254740993";
const otherId = "9007199254740994";
const list = "/test/list.txt";

function row(username, status, fields) {
  return { accountId: "100", username, status, list, at: "2026-11-20T09:42:03.551Z", ...fields };
}

test("upgrade-log previews and applies only verified historical IDs", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "xmb-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = path.join(dir, "results.jsonl");
  const mapping = path.join(dir, "mapping.json");
  const feed = path.join(dir, "feed.json");
  const run = (...args) => exec(process.execPath, [cli, "upgrade-log", ...args], {
    env: { ...process.env, X_MASS_BLOCKER_HOME: dir },
  });
  const report = async (...args) => JSON.parse((await run(...args)).stdout);
  const lines = [
    JSON.stringify(row("Verified", "action_pending", { actionId: "a", action: "block", userId })),
    JSON.stringify(row("verified", "blocked", { actionId: "a" })).replace(/}$/, ',"extra":9007199254740995}  \r'),
    JSON.stringify(row("mapped", "blocked")),
    JSON.stringify(row("conflict", "blocked", { actionId: "b" })),
    JSON.stringify(row("conflict", "action_pending", { actionId: "b", action: "block", userId })),
    JSON.stringify(row("conflict", "action_pending", { actionId: "b", action: "block", userId: otherId })),
    JSON.stringify(row("reused", "already_blocked", { userId })),
    JSON.stringify(row("reused", "already_blocked", { userId: otherId })),
    JSON.stringify(row("reused", "blocked")),
    JSON.stringify(row("feedonly", "blocked")),
    JSON.stringify(row("wrong", "mismatch", { actionId: "c", userId })),
    JSON.stringify(row("wrong", "blocked", { actionId: "c" })),
    JSON.stringify(row("scope", "blocked", { actionId: "different" })),
    JSON.stringify(row("verified", "blocked", { actionId: "a", accountId: "200" })),
    JSON.stringify(row("verified", "already_blocked", { actionId: "a", list: "/different" })),
    '{"username":"torn"',
  ];
  const original = lines.join("\n");
  await writeFile(journal, original);
  await writeFile(feed, JSON.stringify({
    accounts: [
      { username: "FEEDONLY", id: userId },
      { username: "reused", id: otherId },
      { username: "feedonly", id: 42 },
    ],
  }));

  const first = await report("--feed", feed);
  assert.deepEqual(first.backfills.map(({ line, userId }) => [line, userId]), [[2, userId]]);
  assert.deepEqual(first.conflicts.map(({ line }) => line), [4, 5, 6]);
  assert.deepEqual(first.unresolved.map(({ line }) => line), [3, 9, 10, 12, 13, 14, 15]);
  assert.deepEqual(first.unresolved.find(({ line }) => line === 9).candidateIds, [otherId]);
  assert.deepEqual(first.unresolved.find(({ line }) => line === 10).candidateIds, [userId]);
  const mapped = first.unresolved[0];
  await writeFile(mapping, JSON.stringify([
    { line: mapped.line, row: mapped.row, userId: otherId },
    { line: 9, row: { ...first.unresolved[1].row, list: "/stale" }, userId },
  ]));

  const args = ["--mapping", mapping, "--feed", feed];
  const preview = await report(...args);
  assert.deepEqual(preview.backfills.map(({ line, userId }) => [line, userId]), [[2, userId], [3, otherId]]);
  assert.equal(preview.conflicts[0].reason, "mapping does not match the journal row");
  assert.equal(await readFile(journal, "utf8"), original);
  assert.deepEqual((await readdir(dir)).sort(), ["feed.json", "mapping.json", "results.jsonl"]);

  await withStateLock(dir, async () => {
    await assert.rejects(run(...args, "--apply"), /State directory is busy/);
    assert.equal(await readFile(journal, "utf8"), original);
  });

  const applied = await report(...args, "--apply");
  assert.deepEqual(applied.backfills, preview.backfills);
  assert.equal(await readFile(applied.backup, "utf8"), original);
  const expected = [...lines];
  expected[1] = lines[1].replace(/}/, `,"userId":"${userId}"}`);
  expected[2] = lines[2].replace(/}/, `,"userId":"${otherId}"}`);
  assert.equal(await readFile(journal, "utf8"), expected.join("\n"));

  const log = await ResultLog.load(journal, "100");
  assert.equal(log.lastAction("feedonly").userId, undefined);
  assert.equal(log.lastAction("reused").userId, undefined);
  assert.deepEqual(log.pardoned(list, []).map((entry) => entry.username), ["verified", "mapped"]);

  const rerun = await report(...args, "--apply");
  assert.deepEqual(rerun.backfills, []);
  assert.equal(rerun.backup, null);
  assert.equal(await readFile(journal, "utf8"), expected.join("\n"));
  assert.equal(await readFile(applied.backup, "utf8"), original);
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes(".backup-")), [path.basename(applied.backup)]);
});
