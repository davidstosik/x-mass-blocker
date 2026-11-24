import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { chromium } from "playwright-core";
import { CliError, NotLoggedInError } from "./errors.js";

const { version: PLAYWRIGHT_VERSION } = createRequire(import.meta.url)("playwright-core/package.json");

// A page we serve ourselves (never hits the network), used to read the user agent data
// that Chrome only exposes on https pages.
const PROBE_URL = "https://x-mass-blocker.invalid/";

/**
 * Launches the installed Google Chrome, or Playwright's own Chromium if the user installed it.
 * The flags hide the usual automation markers (navigator.webdriver, the "controlled by" bar).
 */
export async function launchChrome({ headless, args = [], handleSIGINT }) {
  const options = {
    headless,
    handleSIGINT,
    chromiumSandbox: true,
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--disable-blink-features=AutomationControlled", ...args],
  };
  try {
    return await chromium.launch({ ...options, channel: "chrome" });
  } catch (chromeError) {
    try {
      return await chromium.launch(options);
    } catch (chromiumError) {
      throw new CliError(
        "Could not start Google Chrome or Playwright Chromium with the Chromium sandbox enabled.\n" +
          `Google Chrome: ${launchErrorSummary(chromeError)}\n` +
          `Playwright Chromium: ${launchErrorSummary(chromiumError)}\n` +
          "Use an environment that supports Chromium sandboxing. If a browser is missing, install Chrome " +
          "from https://www.google.com/chrome/ or install Playwright's Chromium with " +
          `npx playwright@${PLAYWRIGHT_VERSION} install chromium`,
      );
    }
  }
}

function launchErrorSummary(error) {
  if (error.message.includes("Chromium sandboxing failed!")) return "Chromium sandboxing failed.";
  return error.message.split("\n")[0];
}

function isPrivate(stats) {
  return (process.getuid === undefined || stats.uid === process.getuid()) && (stats.mode & 0o077) === 0;
}

async function checkSessionDirectory(dir) {
  const stats = await lstat(dir);
  if (!stats.isDirectory() || !isPrivate(stats)) {
    throw new CliError(`Session directory must be a private directory owned by you (mode 0700): ${dir}`);
  }
}

/** Reads the saved Playwright storageState. Throws NotLoggedInError if there is none. */
export async function readSession(file) {
  let contents;
  try {
    await checkSessionDirectory(path.dirname(file));
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.nlink !== 1 || !isPrivate(stats)) {
        throw new CliError("Expected a private regular file owned by you (mode 0600) with one link.");
      }
      contents = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error.code === "ENOENT") throw new NotLoggedInError();
    throw new CliError(`Could not read ${file}: ${error.message}`);
  }
  let state;
  try {
    state = JSON.parse(contents);
  } catch {
    throw new CliError(`Could not read ${file}: invalid session JSON.`);
  }
  if (!Array.isArray(state?.cookies) || !state.cookies.some((cookie) => cookie?.name === "auth_token")) {
    throw new NotLoggedInError();
  }
  return state;
}

/** Saves a Playwright storageState by replacing the destination with a private file. */
export async function saveSession(file, state) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await checkSessionDirectory(dir);
  const temporary = path.join(dir, `.session-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.chmod(0o600);
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`);
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** Chrome with the saved X session, made to look like a regular (non-headless) Chrome. */
export class XBrowser {
  #browser;
  #context;
  #userAgentOverride = null;

  constructor(browser, context) {
    this.#browser = browser;
    this.#context = context;
  }

  /** `storageState` is a session read with readSession. */
  static async start({ storageState, headed = false, handleSIGINT }) {
    const browser = await launchChrome({
      headless: !headed,
      handleSIGINT,
      args: ["--blink-settings=imagesEnabled=false"],
    });
    try {
      const userAgent = (await realUserAgent(browser)).replace("HeadlessChrome", "Chrome");
      const context = await browser.newContext({ storageState, userAgent });
      await context.addCookies([{ name: "lang", value: "en", domain: ".x.com", path: "/", secure: true }]);
      const xBrowser = new XBrowser(browser, context);
      xBrowser.#userAgentOverride = await xBrowser.#headlessBrandsOverride(userAgent);
      return xBrowser;
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  }

  get isConnected() {
    return this.#browser.isConnected();
  }

  async newPage() {
    const page = await this.#context.newPage();
    if (this.#userAgentOverride) {
      const cdp = await this.#context.newCDPSession(page);
      await cdp.send("Network.setUserAgentOverride", this.#userAgentOverride);
    }
    return page;
  }

  async close() {
    await this.#browser.close().catch(() => {});
  }

  /**
   * Headless Chrome reports a "HeadlessChrome" brand in navigator.userAgentData and in the
   * Sec-CH-UA headers. If it does, build a CDP override with the brand renamed.
   */
  async #headlessBrandsOverride(userAgent) {
    const page = await this.#context.newPage();
    try {
      await page.route(PROBE_URL, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
      await page.goto(PROBE_URL);
      const data = await page.evaluate(() =>
        navigator.userAgentData?.getHighEntropyValues([
          "architecture",
          "bitness",
          "fullVersionList",
          "model",
          "platformVersion",
          "wow64",
        ]),
      );
      if (!data || !JSON.stringify(data.brands).includes("Headless")) return null;

      const rename = ({ brand, version }) => ({ brand: brand.replace("HeadlessChrome", "Google Chrome"), version });
      const { brands, fullVersionList, platform, platformVersion, architecture, bitness, model, mobile, wow64 } = data;
      return {
        userAgent,
        userAgentMetadata: {
          brands: brands.map(rename),
          fullVersionList: fullVersionList.map(rename),
          platform,
          platformVersion,
          architecture,
          bitness,
          model,
          mobile,
          wow64,
        },
      };
    } finally {
      await page.close();
    }
  }
}

async function realUserAgent(browser) {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { userAgent } = await cdp.send("Browser.getVersion");
    return userAgent;
  } finally {
    await cdp.detach();
  }
}
