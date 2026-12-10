#!/usr/bin/env node
/**
 * Is everything this shim will load actually served? Run before `npm publish`,
 * and it refuses the publish if not.
 *
 * A shim names one runtime by URL (`shim/pin.ts`), and that runtime names its
 * characters' GLBs by URL. Publish a shim whose runtime is not on the host, or
 * whose runtime names a GLB that is not, and every customer who installs it
 * gets an avatar that never appears. Nothing but the host can say so, and
 * after the publish it is too late, because npm versions cannot be reused.
 *
 * So this asks the host, from outside, what a customer's browser will ask:
 *
 *   - the runtime at the pinned URL: 200, JavaScript, open CORS;
 *   - every `chunk.<hash>.js` it imports, and every chunk those import (a
 *     runtime is one file and imports none, but a dev runtime built before
 *     2026-10-19 split, and the host still serves those): the same;
 *   - every `characters/<name>.<hash>.glb` (and `<name>-still.<hash>.webp`,
 *     `<name>-mouth.<hash>.json`) the runtime's text, or a chunk's, names, resolved
 *     against the runtime's URL the way the runtime resolves it: 200, open CORS;
 *   - and every `.glb` and `.json` sealed: the host serves the runtime's own
 *     format and never a glTF file or readable JSON, so each must begin `VQAV`;
 *   - `/LICENSE` and `/NOTICE`, which the runtime's banner and every GLB's
 *     copyright field point at: 200;
 *   - and all of it again on the host's other name (`TWIN_HOSTS`): a page whose
 *     policy refuses one name loads the runtime and its files from the other,
 *     so a file missing from either is a face that never appears on some page.
 *
 * It reads the GLB names out of the runtime rather than from a build's output
 * directory, so it needs nothing but the pin and the network, and runs the
 * same in private before the export as in public before the publish.
 *
 *   node packages/avatar/scripts/check-hosted.mjs              # the pin in shim/pin.ts
 *   node packages/avatar/scripts/check-hosted.mjs --production # ...and it must be cdn.voqalize.com
 *   node packages/avatar/scripts/check-hosted.mjs <runtime-url>
 *   node packages/avatar/scripts/check-hosted.mjs --android [faces.pin]
 *
 * `--android` asks the same of the Android library's pin
 * (`android/voqalize-avatar/faces.pin`): every face file it names, at
 * `cdn.voqalize.com/characters/`, 200 and sealed. Its build runs it before
 * every publish to Maven Central.
 *
 * No dependencies: it runs in the public checkout's release job with nothing
 * installed.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const PRODUCTION = "https://cdn.voqalize.com";

/**
 * Each avatar host's other name: one bucket behind one load balancer, served
 * under both. `avatar.voqalize.com` is the name every release before 0.7
 * pinned, and stays until no page asks for it. The runtime (`client/hosts.ts`)
 * and the shim (`shim/index.ts`) keep the same pairs; `test/hosts.test.ts`
 * holds the copies equal.
 */
export const TWIN_HOSTS = Object.freeze({
  "cdn.voqalize.com": "avatar.voqalize.com",
  "avatar.voqalize.com": "cdn.voqalize.com",
  "cdn.dev.voqalize.com": "avatar.dev.voqalize.com",
  "avatar.dev.voqalize.com": "cdn.dev.voqalize.com",
});

/** `url` on its host's other name, or `null` where the host has none. */
export function twinUrl(url) {
  const parsed = new URL(url);
  const other = TWIN_HOSTS[parsed.host];
  if (!other) return null;
  parsed.host = other;
  return parsed.href;
}

/** Every hosted character file the runtime's text names, as written there. */
export function namedCharacters(runtimeText) {
  return [...new Set(runtimeText.match(/characters\/[a-z0-9_-]+(?:\.(?:desktop|phone))?\.[0-9a-f]{12}\.(?:glb|webp|json|vqav)/g) ?? [])].sort();
}

/** Every chunk a runtime module imports, as written there: beside it, in `runtime/`. */
export function namedChunks(moduleText) {
  return [...new Set(moduleText.match(/(?<=["']\.\/)chunk\.[A-Z0-9]+\.js(?=["'])/g) ?? [])].sort();
}

/** The face's wasm the runtime names beside it, in `runtime/`. */
export function namedWasm(moduleText) {
  return [...new Set(moduleText.match(/(?<=["']\.\/)avatar\.[0-9a-f]{12}\.wasm(?=["'])/g) ?? [])].sort();
}

/**
 * Check the runtime at `runtimeUrl` and everything it names. Returns one row
 * per URL, `{ url, ok, why }`, and never throws for a bad host: a network error
 * is a row that is not ok.
 */
export async function checkHosted(runtimeUrl, { fetch: get = fetch } = {}) {
  const rows = [];
  const ask = async (url, want) => {
    try {
      const res = await get(url, { headers: { Origin: "https://example.com" } });
      const why = [];
      if (res.status !== 200) why.push(`${res.status}`);
      if (want.cors && res.headers.get("access-control-allow-origin") !== "*") {
        why.push(`Access-Control-Allow-Origin ${res.headers.get("access-control-allow-origin") ?? "missing"}`);
      }
      if (want.type && !want.type.test(res.headers.get("content-type") ?? "")) {
        why.push(`Content-Type ${res.headers.get("content-type") ?? "missing"}`);
      }
      const text = want.body && res.status === 200 ? await res.text() : null;
      if (want.sealed && res.status === 200) {
        const head = new Uint8Array(await res.arrayBuffer()).subarray(0, 4);
        if (String.fromCharCode(...head) !== "VQAV") why.push("not a sealed file");
      } else if (!want.body) await res.body?.cancel();
      rows.push({ url, ok: why.length === 0, why: why.join(", ") });
      return text;
    } catch (err) {
      rows.push({ url, ok: false, why: err.cause?.code ?? err.message });
      return null;
    }
  };

  const runtime = await ask(runtimeUrl, { cors: true, type: /javascript/, body: true });
  if (runtime !== null) {
    // The runtime's text and every chunk's, read once each: a module the
    // browser can fetch is a module that must be served.
    let text = runtime;
    const seen = new Set([runtimeUrl]);
    const walk = async (module, url) => {
      for (const chunk of namedChunks(module)) {
        const at = new URL(`./${chunk}`, url).href;
        if (seen.has(at)) continue;
        seen.add(at);
        const body = await ask(at, { cors: true, type: /javascript/, body: true });
        if (body !== null) { text += body; await walk(body, at); }
      }
    };
    await walk(runtime, runtimeUrl);
    for (const wasm of namedWasm(runtime)) await ask(new URL(`./${wasm}`, runtimeUrl).href, { cors: true, type: /^application\/wasm/ });
    const glbs = namedCharacters(text);
    if (glbs.length === 0) rows.push({ url: runtimeUrl, ok: false, why: "names no character" });
    // `../` because the runtime lives in `runtime/` and the faces beside it
    // (scripts/build-web.mjs).
    // A GLB, a mouth chart and a `.vqav` face are sealed; only the still is served as it is.
    for (const glb of glbs) await ask(new URL(`../${glb}`, runtimeUrl).href, { cors: true, sealed: !glb.endsWith(".webp") });
  }
  for (const name of ["LICENSE", "NOTICE"]) await ask(new URL(`/${name}`, runtimeUrl).href, {});
  return rows;
}

/** The runtime URL a shim is released with, read from `shim/pin.ts`. */
export async function pinnedRuntime() {
  const pin = await readFile(new URL("../shim/pin.ts", import.meta.url), "utf8");
  const [, url] = pin.match(/export const RUNTIME_URL = "([^"]+)";/) ?? [];
  if (!url) throw new Error("shim/pin.ts: no `export const RUNTIME_URL = \"...\";`");
  return url;
}

/** Is every file in the Android library's pin served, sealed, from the production host? */
export async function checkAndroidPin(pinText, { fetch: get = fetch } = {}) {
  const files = pinText.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (!files.length) return [{ url: "faces.pin", ok: false, why: "names no face" }];
  return Promise.all(files.map(async (file) => {
    const url = `${PRODUCTION}/characters/${file}`;
    try {
      const r = await get(url, { headers: { Range: "bytes=0-3" } });
      const head = Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString("latin1");
      return { url, ok: r.ok && head === "VQAV", why: r.ok ? (head === "VQAV" ? "" : "not sealed") : `HTTP ${r.status}` };
    } catch (e) {
      return { url, ok: false, why: e.message };
    }
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--android")) {
  const pin = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? fileURLToPath(new URL("../../../android/voqalize-avatar/faces.pin", import.meta.url));
  const rows = await checkAndroidPin(await readFile(pin, "utf8"));
  for (const { url, ok, why } of rows) console.log(`${ok ? "ok  " : "FAIL"}  ${url}${why ? `  (${why})` : ""}`);
  if (rows.some((r) => !r.ok)) {
    console.error("\n! not every face the Android library pins is served. Upload the runtime build first; do not publish.");
    process.exit(1);
  }
  console.log("\nevery face the Android library pins is served.");
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const production = args.includes("--production");
  const url = args.find((a) => !a.startsWith("--")) ?? (await pinnedRuntime());
  if (production && new URL(url).origin !== PRODUCTION) {
    console.error(`! the pin names ${new URL(url).origin}, not ${PRODUCTION}.`);
    console.error("  A shim released against any other host breaks for every customer; rebuild the runtime");
    console.error("  without RUNTIME_BASE and commit the pin it writes.");
    process.exit(1);
  }
  const twin = twinUrl(url);
  const rows = [...await checkHosted(url), ...(twin ? await checkHosted(twin) : [])];
  for (const { url: u, ok, why } of rows) console.log(`${ok ? "ok  " : "FAIL"}  ${u}${why ? `  (${why})` : ""}`);
  if (rows.some((r) => !r.ok)) {
    console.error("\n! not everything this shim loads is served. Upload first (scripts/upload-runtime.mjs); do not publish.");
    process.exit(1);
  }
  console.log("\neverything this shim loads is served.");
}
