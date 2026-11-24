import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readSession, XBrowser } from "./browser.js";
import { DAY, MASS_UNBLOCK, MAX_FAILURES_IN_A_ROW, TIMING } from "./config.js";
import { CliError, NotLoggedInError } from "./errors.js";
import { listId, loadList } from "./list.js";
import { AccountIdentityError, AccountVerificationRateLimitError, checkLogin, verifyAccountId } from "./login.js";
import { inspectProfile } from "./profile.js";
import { ResultLog } from "./results.js";
import { withStateLock } from "./state-lock.js";

const TEMPORARY = new Set(["rate_limited", "error"]);
const ACTED = new Set(["blocked", "unblocked", "would_block", "would_unblock"]);

const STOP_MESSAGES = {
  daily_cap: (cap) => `Daily cap reached (${cap} blocks and unblocks in the last 24 hours).`,
  rate_limited: () => "X rate limited this account.",
  interrupted: () => "Interrupted.",
  too_many_failures: () => `${MAX_FAILURES_IN_A_ROW} accounts failed in a row.`,
};

/**
 * Unblocks the accounts it blocked that were removed from the list (pardoned), then blocks
 * every account on the list that isn't done yet. Each action intent is saved before the click.
 */
export async function run(options, dependencies) {
  return withStateLock(path.dirname(options.paths.session), () => runLocked(options, dependencies));
}

async function runLocked(
  { paths, list, limit, dailyCap, dryRun, headed, recheck, unblock, allowMassUnblock, progress, signal },
  { startBrowser = (options) => XBrowser.start(options) } = {},
) {
  const runner = new Runner({ sessionFile: paths.session, dailyCap, dryRun, headed, progress, startBrowser, signal });
  let log;
  let handles;
  let heldBack;
  let stopped;
  try {
    signal?.throwIfAborted();
    const accountId = await runner.authenticate();
    signal?.throwIfAborted();
    log = await ResultLog.load(paths.results, accountId);
    const source = listId(list);
    handles = await loadList(list, { signal });

    const pardons = unblock
      ? pardonedAccounts(log, source, handles, { allowMassUnblock, progress })
      : { toUnblock: [], heldBack: 0 };
    const { toUnblock } = pardons;
    heldBack = pardons.heldBack;
    const toBlock = recheck ? handles : handles.filter((handle) => !log.isDone(handle));
    const tasks = [
      ...toUnblock.map(({ username, userId }) => ({ handle: username, unblock: true, expectedUserId: userId })),
      ...toBlock.map((handle) => ({ handle, unblock: false })),
    ];
    const queue = limit ? tasks.slice(0, limit) : tasks;
    progress(
      `${handles.length} accounts on the list, ${handles.length - toBlock.length} already done` +
        `${toUnblock.length ? `, ${toUnblock.length} removed since the tool blocked them` : ""}. ` +
        `Visiting ${queue.length}${dryRun ? " (dry run: nothing will be blocked or unblocked)" : ""}.`,
    );

    stopped = await runner.process(queue, log, source);
  } catch (error) {
    if (signal?.aborted && error === signal.reason) stopped = "interrupted";
    else if (error instanceof AccountVerificationRateLimitError) stopped = "rate_limited";
    else throw error;
  } finally {
    await runner.close();
  }

  if (signal?.aborted) stopped = "interrupted";
  if (stopped) progress(`Stopped early: ${STOP_MESSAGES[stopped](dailyCap)} Run again later.`);

  const count = (status) => runner.counts[status] ?? 0;
  const failed = count("failed");
  const acted = [...ACTED].reduce((sum, status) => sum + count(status), 0);
  return {
    dryRun,
    visited: runner.visited,
    blocked: count("blocked"),
    unblocked: count("unblocked"),
    ...(dryRun ? { wouldBlock: count("would_block"), wouldUnblock: count("would_unblock") } : {}),
    skipped: runner.visited - acted - failed,
    failed,
    byStatus: runner.counts,
    remaining: handles?.filter((handle) => !log.isDone(handle)).length ?? null,
    ...(heldBack ? { unblockHeldBack: heldBack } : {}),
    stopped,
  };
}

/** Accounts to unblock, unless so many left the list at once that the download looks broken. */
function pardonedAccounts(log, source, handles, { allowMassUnblock, progress }) {
  const pardoned = log.pardoned(source, handles);
  const expected = Math.max(MASS_UNBLOCK.minimum, Math.ceil(MASS_UNBLOCK.share * log.blockedFrom(source).length));
  if (pardoned.length <= expected || allowMassUnblock) return { toUnblock: pardoned, heldBack: 0 };

  progress(
    `${pardoned.length} accounts this tool blocked are no longer on the list, more than the ${expected} expected. ` +
      "That could be a broken download, so none will be unblocked. " +
      "If the list really shrank, run again with --allow-mass-unblock.",
  );
  return { toUnblock: [], heldBack: pardoned.length };
}

class Runner {
  counts = {};
  visited = 0;
  #browser = null;
  #page = null;
  #accountId = null;

  constructor({ sessionFile, dailyCap, dryRun, headed, progress, startBrowser, signal }) {
    Object.assign(this, { sessionFile, dailyCap, dryRun, headed, progress, startBrowser, signal });
  }

  async authenticate() {
    try {
      await this.#ensurePage();
    } catch (error) {
      this.signal?.throwIfAborted();
      if (error instanceof CliError || error instanceof AccountVerificationRateLimitError) throw error;
      throw new CliError(error.message);
    }
    return this.#accountId;
  }

  async close() {
    await this.#browser?.close();
  }

  /** Returns the reason for an early stop, or null. */
  async process(queue, log, source) {
    let failuresInARow = 0;
    for (const [index, task] of queue.entries()) {
      this.signal?.throwIfAborted();
      if (this.#dailyCapReached(log)) return "daily_cap";

      const { status, note, rateLimited, userId, actionId, recorded } = await this.#visit(task, log, source);
      if (!this.dryRun && !recorded) await log.record(task.handle, status, { note, list: source, userId, actionId });
      this.counts[status] = (this.counts[status] ?? 0) + 1;
      this.visited++;
      const position = `[${String(index + 1).padStart(String(queue.length).length)}/${queue.length}]`;
      const verb = task.unblock ? "unblock" : "block";
      this.progress(`${position} ${verb} @${task.handle}: ${status.replaceAll("_", " ")}${note ? ` (${note})` : ""}`);

      this.signal?.throwIfAborted();
      if (status === "failed") {
        if (rateLimited) return "rate_limited";
        if (++failuresInARow >= MAX_FAILURES_IN_A_ROW) return "too_many_failures";
      } else {
        failuresInARow = 0;
      }
      if (index < queue.length - 1) await pause(ACTED.has(status) ? TIMING.afterBlock : TIMING.afterSkip, this.signal);
    }
    return null;
  }

  /** One account, retrying temporary errors (30s, 15 min, 15 min) before giving up. */
  async #visit({ handle, unblock, expectedUserId }, log, source) {
    let targetId = expectedUserId;
    for (let attempt = 0; ; attempt++) {
      this.signal?.throwIfAborted();
      const pending = log.pendingAction(handle);
      let outcome = await this.#attempt(handle, unblock, targetId ?? pending?.userId);
      const observed = pending?.action === "block" ? "already_blocked" : "not_blocked";
      if (pending && outcome.status === observed) {
        return { ...outcome, actionId: pending.actionId, note: "state observed after an unconfirmed action" };
      }

      if (outcome.item) {
        this.signal?.throwIfAborted();
        targetId = outcome.userId;
        const intent = await log.recordPending(handle, unblock ? "unblock" : "block", { list: source, userId: targetId });
        if (this.signal?.aborted) {
          await log.record(handle, "action_failed", { ...intent, note: "interrupted before clicking" });
          this.signal.throwIfAborted();
        }
        outcome = await this.#sendAction(outcome.item, handle, unblock, targetId);
        if (outcome.status === "blocked" || outcome.status === "unblocked") {
          const note = unblock ? "no longer on the list" : undefined;
          await log.record(handle, outcome.status, { ...intent, note });
          return { ...outcome, note, recorded: true };
        }
        if (outcome.rejected) await log.record(handle, "action_failed", { ...intent, note: outcome.note });
      }

      if (!TEMPORARY.has(outcome.status)) return outcome;
      this.signal?.throwIfAborted();

      const rateLimited = outcome.status === "rate_limited";
      // A logged-out profile page looks like one that never loads, so check before retrying.
      if (!rateLimited && (await this.#checkLoginQuietly()) === "out") throw notLoggedIn();

      const delays = TIMING.retryDelays;
      if (attempt >= delays.length) return { status: "failed", note: outcome.note, rateLimited };
      const delay = rateLimited ? Math.max(delays[attempt], TIMING.rateLimitWait) : delays[attempt];
      this.progress(`  @${handle}: ${outcome.note ?? outcome.status}. Retrying in ${formatDuration(delay)}.`);
      await wait(delay, this.signal);
    }
  }

  async #attempt(handle, unblock, expectedUserId) {
    try {
      await this.#ensurePage();
      const verdict = await inspectProfile(this.#page, handle, { requireVerifiedState: !this.dryRun });
      if (verdict.status === "logged_out") throw notLoggedIn();
      if ((unblock || expectedUserId !== undefined) &&
          (verdict.status === "ready" || verdict.status === "already_blocked")) {
        if (!expectedUserId || !verdict.userId) return { status: "mismatch", note: "could not verify X user ID" };
        if (expectedUserId !== verdict.userId) return { status: "mismatch", note: "X user ID differs from the recorded ID" };
      }
      if (unblock) {
        if (verdict.status === "ready") return { status: "not_blocked", userId: verdict.userId };
        if (verdict.status !== "already_blocked") return verdict;
      } else if (verdict.status !== "ready") {
        return verdict;
      }
      if (!this.dryRun && !verdict.userId) return { status: "mismatch", note: "could not verify X user ID" };
      return await checkActionMenu(this.#page, handle, { unblock, dryRun: this.dryRun, userId: verdict.userId });
    } catch (error) {
      if (error instanceof NotLoggedInError || error instanceof AccountIdentityError ||
          error instanceof AccountVerificationRateLimitError) throw error;
      return this.#resetPage(error);
    }
  }

  async #sendAction(item, handle, unblock, userId) {
    try {
      return await sendAction(this.#page, item, handle, { unblock, userId });
    } catch (error) {
      return this.#resetPage(error);
    }
  }

  async #resetPage(error) {
    await this.#page?.close().catch(() => {});
    this.#page = null;
    return { status: "error", note: error.message.split("\n")[0] };
  }

  async #ensurePage() {
    if (!this.#browser?.isConnected) {
      await this.#browser?.close();
      const storageState = await readSession(this.sessionFile);
      this.signal?.throwIfAborted();
      this.#browser = await this.startBrowser({ storageState, headed: this.headed, handleSIGINT: false });
      this.#page = null;
    }
    if (this.#page && !this.#page.isClosed()) return;
    const page = await this.#browser.newPage();
    try {
      const login = await checkLogin(page);
      if (login === "out") throw notLoggedIn();
      if (login === "unknown") throw new Error("Could not confirm the X login. Try again later.");
      const accountId = await verifyAccountId(page);
      if (this.#accountId !== null && accountId !== this.#accountId) {
        throw new AccountIdentityError("The signed-in X account changed during the run. Start a new run to use that account.");
      }
      this.#accountId = accountId;
      this.#page = page;
    } catch (error) {
      await page.close().catch(() => {});
      throw error;
    }
  }

  async #checkLoginQuietly() {
    try {
      // Leave opening and verifying a replacement page to the next attempt.
      if (!this.#page || this.#page.isClosed()) return "unknown";
      return await checkLogin(this.#page);
    } catch (error) {
      if (error instanceof NotLoggedInError || error instanceof AccountIdentityError ||
          error instanceof AccountVerificationRateLimitError) throw error;
      return "unknown";
    }
  }

  #dailyCapReached(log) {
    if (!this.dailyCap || this.dryRun) return false;
    return log.countActionsSince(Date.now() - DAY) >= this.dailyCap;
  }
}

/** Opens the ··· menu and checks the target and action before returning the item to click. */
async function checkActionMenu(page, handle, { unblock, dryRun, userId }) {
  await page.locator('[data-testid="userActions"]').first().click();
  const menu = page.locator('[role="menu"]');
  const item = menu
    .locator('[data-testid="block"], [data-testid="unblock"]')
    .or(menu.getByRole("menuitem", { name: /^(un)?block @\w+$/i }))
    .first();
  if (!(await isVisibleSoon(item))) return closeMenu(page, { status: "error", note: "no Block item in the ··· menu" });

  const text = (await item.innerText()).trim();
  const shown = text.match(/@(\w+)/)?.[1];
  if (shown?.toLowerCase() !== handle.toLowerCase()) {
    return closeMenu(page, { status: "mismatch", note: `menu reads "${text}"` });
  }
  const isBlocked = (await item.getAttribute("data-testid")) === "unblock" || /^unblock/i.test(text);
  if (isBlocked !== unblock) {
    if (dryRun) return closeMenu(page, { status: isBlocked ? "already_blocked" : "not_blocked" });
    return closeMenu(page, { status: "error", note: "menu disagrees with the verified block state" });
  }
  if (dryRun) return closeMenu(page, { status: unblock ? "would_unblock" : "would_block" });

  return { item, userId };
}

async function sendAction(page, item, handle, { unblock, userId }) {
  const action = unblock ? "destroy" : "create";
  const response = page.waitForResponse(
    (candidate) => matchesActionResponse(candidate, action, userId),
    { timeout: TIMING.confirmTimeout + 5000 },
  ).catch(() => null);

  let clickError;
  try {
    await item.click({ timeout: 5000 });
    // X always asks to confirm a block. An unblock may go through without asking.
    const confirm = page.locator('[data-testid="confirmationSheetConfirm"]');
    await confirm.click({ timeout: unblock ? 3000 : 5000 }).catch(() => {});
  } catch (error) {
    clickError = error;
  }

  // A click can throw after dispatching an action. Give its response time to arrive.
  const result = await response;
  if (!result) {
    if (clickError) throw clickError;
    return { status: "error", note: "no matching block action response from X" };
  }
  const status = result.status();
  if (!result.ok()) {
    return {
      rejected: true,
      status: status === 429 ? "rate_limited" : "error",
      note: `blocks/${action} returned HTTP ${status}`,
    };
  }

  const body = await result.json().catch(() => null);
  const confirmedHandle = typeof body?.screen_name === "string" ? body.screen_name.toLowerCase() : null;
  if (body?.id_str !== userId || confirmedHandle !== handle.toLowerCase()) {
    return { status: "error", note: `blocks/${action} did not confirm @${handle}` };
  }
  return { status: unblock ? "unblocked" : "blocked" };
}

function matchesActionResponse(response, action, userId) {
  const url = new URL(response.url());
  if (url.origin !== "https://x.com" || url.pathname !== `/i/api/1.1/blocks/${action}.json`) return false;
  const request = response.request();
  if (request.method() !== "POST") return false;
  const ids = new URLSearchParams(request.postData()).getAll("user_id");
  return ids.length === 1 && ids[0] === userId;
}

async function closeMenu(page, outcome) {
  await page.keyboard.press("Escape");
  return outcome;
}

async function isVisibleSoon(locator) {
  try {
    await locator.waitFor({ timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function pause([min, max], signal) {
  return wait(min + Math.random() * (max - min), signal);
}

async function wait(delay, signal) {
  try {
    await sleep(delay, undefined, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}

function formatDuration(ms) {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)}s`;
}

function notLoggedIn() {
  return new NotLoggedInError("Not logged in to X: the saved session expired or was logged out. Run `x-mass-blocker login` again.");
}
