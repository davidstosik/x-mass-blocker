import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { launchChrome, readSession, saveSession } from "../src/browser.js";
import { CliError, NotLoggedInError } from "../src/errors.js";
import { login } from "../src/login.js";
import { run } from "../src/runner.js";

const sandboxFailure = new Error(
  "browserType.launch: Target page, context or browser has been closed\nChromium sandboxing failed!",
);

const session = {
  cookies: [
    { name: "auth_token", value: "fixture", domain: ".x.com" },
    { name: "ct0", value: "fixture", domain: "x.com" },
    { name: "session", value: "fixture", domain: "api.x.com" },
  ],
  origins: [{ origin: "https://x.com", localStorage: [{ name: "fixture", value: "fixture" }] }],
};

async function sessionFixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "x-mass-blocker-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, "session.json") };
}

test("saving replaces an existing session with a fresh private file", async (t) => {
  const { dir, file } = await sessionFixture(t);
  await assert.rejects(readSession(file), NotLoggedInError);
  await writeFile(file, "old session");
  await chmod(file, 0o644);
  const old = await stat(file);
  await assert.rejects(readSession(file), /Expected a private regular file/);
  await saveSession(file, session);
  const current = await stat(file);
  assert.notEqual(current.ino, old.ino);
  assert.equal(current.mode & 0o777, 0o600);
  assert.deepEqual(await readSession(file), session);
  assert.deepEqual(await readdir(dir), ["session.json"]);
});

test("reading rejects a session symlink and saving replaces it without touching the target", async (t) => {
  const { dir, file } = await sessionFixture(t);
  const target = path.join(dir, "placeholder");
  await writeFile(target, "placeholder", { mode: 0o600 });
  await chmod(target, 0o644);
  await symlink(target, file);
  await assert.rejects(readSession(file), (error) => error instanceof CliError && !(error instanceof NotLoggedInError));
  await saveSession(file, session);
  assert.equal(await readFile(target, "utf8"), "placeholder");
  assert.equal((await stat(target)).mode & 0o777, 0o644);
  assert.deepEqual(await readSession(file), session);
});

test("session access rejects shared and symlinked state directories", async (t) => {
  const { dir } = await sessionFixture(t);
  const stateDir = path.join(dir, "state");
  await mkdir(stateDir);
  await chmod(stateDir, 0o755);
  const file = path.join(stateDir, "session.json");
  await assert.rejects(saveSession(file, session), /Session directory must be a private directory/);
  await assert.rejects(readSession(file), /Session directory must be a private directory/);
  await chmod(stateDir, 0o700);
  const alias = path.join(dir, "alias");
  await symlink(stateDir, alias);
  const aliasFile = path.join(alias, "session.json");
  await assert.rejects(saveSession(aliasFile, session), /Session directory must be a private directory/);
  await assert.rejects(readSession(aliasFile), /Session directory must be a private directory/);
  assert.deepEqual(await readdir(stateDir), []);
});

test("session reads reject hard links and failed replacement removes the temporary file", async (t) => {
  const { dir, file } = await sessionFixture(t);
  const original = path.join(dir, "original");
  await saveSession(original, session);
  await link(original, file);
  await assert.rejects(readSession(file), /with one link/);
  const directory = path.join(dir, "occupied");
  await mkdir(directory);
  await assert.rejects(saveSession(directory, session));
  assert.deepEqual((await readdir(dir)).sort(), ["occupied", "original", "session.json"]);
});

test("interactive login saves cookies and HTTPS storage only for the X hosts the CLI uses", async (t) => {
  const { file } = await sessionFixture(t);
  const context = {
    newPage: async () => ({ goto: async () => {} }),
    cookies: async () => session.cookies,
    storageState: async () => ({
      cookies: [
        ...session.cookies,
        ...[".google.com", "notx.com", "x.com.example", "unrelated.x.com"].map((domain) => ({
          name: "auth_token", value: "excluded-fixture", domain,
        })),
      ],
      origins: [
        ...session.origins,
        ...["http://x.com", "https://x.com:444", "https://x.com.example", "https://apple.com"].map((origin) => ({
          origin, localStorage: [],
        })),
      ],
    }),
  };
  t.mock.method(chromium, "launch", async () => ({ newContext: async () => context, close: async () => {} }));
  await login(file, () => {});
  assert.deepEqual(await readSession(file), session);
});

test("falls back to sandboxed Chromium when the Chrome channel cannot start", async (t) => {
  const browser = {};
  const launch = t.mock.method(chromium, "launch", async ({ channel }) => {
    if (channel === "chrome") throw sandboxFailure;
    return browser;
  });

  assert.equal(await launchChrome({ headless: true }), browser);
  assertSandboxedAttempts(launch, true);
});

test("login reports sandbox startup failure before navigating", async (t) => {
  const launch = mockFailedLaunch(t);

  await assert.rejects(login("unused-session.json", () => {}), checkLaunchError);
  assertSandboxedAttempts(launch, false);
});

for (const headed of [true, false]) {
  test(`authenticated ${headed ? "headed" : "headless"} run reports sandbox startup failure`, async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "x-mass-blocker-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = { session: path.join(dir, "session.json"), results: path.join(dir, "results.jsonl") };
    const list = path.join(dir, "handles.txt");
    await saveSession(paths.session, session);
    await writeFile(list, "fixture_account\n");
    const launch = mockFailedLaunch(t);

    await assert.rejects(run({ paths, list, headed, dryRun: true, progress: () => {} }), checkLaunchError);
    assertSandboxedAttempts(launch, !headed);
  });
}

function mockFailedLaunch(t) {
  return t.mock.method(chromium, "launch", async ({ channel }) => {
    if (channel === "chrome") throw new Error("Chrome channel is missing");
    throw sandboxFailure;
  });
}

function checkLaunchError(error) {
  assert.ok(error instanceof CliError);
  assert.match(error.message, /Google Chrome: Chrome channel is missing/);
  assert.match(error.message, /Playwright Chromium: Chromium sandboxing failed/);
  assert.match(error.message, /environment that supports Chromium sandboxing/);
  return true;
}

function assertSandboxedAttempts(launch, headless) {
  const calls = launch.mock.calls.map(({ arguments: [options] }) => options);
  assert.deepEqual(calls.map((options) => options.channel), ["chrome", undefined]);
  for (const options of calls) {
    assert.equal(options.chromiumSandbox, true);
    assert.equal(options.headless, headless);
    assert.ok(!options.args.includes("--no-sandbox"));
  }
}
