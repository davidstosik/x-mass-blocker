import { readFile } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";

const HANDLE = /^\w{1,50}$/;

const isUrl = (source) => /^https?:\/\//i.test(source);

/** How a list is named in the results log: its URL, or the absolute path of the file. */
export function listId(source) {
  return isUrl(source) ? source : path.resolve(source);
}

/** Loads a list of X handles from a URL or a local file. */
export async function loadList(source, { signal } = {}) {
  const text = isUrl(source) ? await download(source, signal) : await readLocal(source);
  const handles = parseList(text);
  if (handles.length === 0) throw new CliError(`No usernames found in ${source}.`);
  return handles;
}

/** One handle per line. Leading @ is optional; duplicates are dropped case-insensitively. */
export function parseList(text) {
  const seen = new Set();
  const handles = [];
  for (const line of text.split(/\r?\n/)) {
    const handle = line.trim().replace(/^@/, "");
    if (!HANDLE.test(handle)) continue;
    const key = handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    handles.push(handle);
  }
  return handles;
}

async function download(url, signal) {
  try {
    const response = await fetch(url, { signal, headers: { "user-agent": "x-mass-blocker" } });
    if (!response.ok) throw new CliError(`Could not download the list from ${url}: HTTP ${response.status}`);
    return await response.text();
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof CliError) throw error;
    throw new CliError(`Could not download the list from ${url}: ${error.cause?.message ?? error.message}`);
  }
}

async function readLocal(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    throw new CliError(`Could not read the list ${file}: ${error.message}`);
  }
}
