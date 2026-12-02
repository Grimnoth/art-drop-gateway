// Art drop gateway: a private review site for an artist's deliveries. Every request needs the shared password over HTTPS,
// except the optional approved-video upload route, which takes its own VIDEO_UPLOAD_TOKEN (see approvedVideoUpload).
// The browser's login box asks for a name and the password. The name labels that person's review.
// ponytail: one shared password and self-declared names, because this tool is temporary.
// To restrict by person, put Cloudflare Access in front and read its verified email.

import { backgroundOption, backgroundReviewUpdate, backgroundSelection, reviewStatus } from "../tools/review-state.mjs";

const THUMB = /^\/thumbs\/(\d{5})_(character|background|combined)\.webp$/;
const FULL = /^\/full\/(\d{5})\/(character|background|combined)\.png$/;
// Files that pull_update.py uploaded for one release. They are never overwritten.
const VERSIONED = /^\/o\/(r\/[0-9a-f]{16}\/(?:Images\/ID(\d{5})\/\2__(character|background|combined)\.png|thumbs\/\d{5}_(?:character|background|combined)\.webp))$/;
const MAGE_ART = /^\/(mage-art\/[0-9a-f]{16}\/(?:(\d{5})\/combined\.(png|webp)|symbols\.png))$/;
const ANIMATION = /^\/animation\/(\d{5})\.mp4$/;
const APPROVED_VIDEO_PREFIX = "approved-videos/";
const OPTION_PAGE = /^\/options\/([A-Za-z0-9][A-Za-z0-9._-]{0,80})$/;
const ID = /^\d{5}$/;
const MAX_BATCH = 200;

const digest = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

/** Returns the reviewer's name, or null if the password is wrong or not configured. */
export async function reviewerName(header, env) {
  if (!env.REVIEW_PASSWORD || !header?.startsWith("Basic ")) return null;
  let decoded;
  try {
    decoded = new TextDecoder().decode(Uint8Array.from(atob(header.slice(6)), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
  const split = decoded.indexOf(":");
  if (split < 0) return null;
  const [given, want] = await Promise.all([digest(decoded.slice(split + 1)), digest(env.REVIEW_PASSWORD)]);
  if (!crypto.subtle.timingSafeEqual(given, want)) return null;
  const name = decoded.slice(0, split).trim().slice(0, 60);
  return name ? name[0].toUpperCase() + name.slice(1) : null;
}

const text = (body, status = 200, headers = {}) =>
  new Response(body, { status, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", ...headers } });

const json = (body, status = 200) => text(body, status, { "Content-Type": "application/json" });

// no-cache makes the browser come back through the login check on each view.
// An unchanged image costs a 304, so the grid stays fast and a wrong password never sees art.
async function object(req, env, key, type, additionalHeaders = {}) {
  const obj = await env.ART.get(key, { onlyIf: req.headers });
  if (!obj) return text("not found", 404);
  const headers = { "Content-Type": type, "Cache-Control": "private, no-cache", ETag: obj.httpEtag, "X-Robots-Tag": "noindex", ...additionalHeaders };
  return new Response(obj.body ?? null, { status: obj.body ? 200 : 304, headers });
}

// Only signed-off clips are uploaded under this key. The password gate
// applies to both the availability check and every media request.
async function approvedVideo(req, bucket, id, downloadHeaders) {
  const key = `${APPROVED_VIDEO_PREFIX}${id}.mp4`;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("Range") || "");
  const head = req.method === "HEAD";
  const ranged = !head && range && (range[1] || range[2]);
  let obj = head || ranged ? await bucket.head(key) : await bucket.get(key);
  if (!obj?.size) return text("not found", 404);

  let bounds;
  const ifRange = req.headers.get("If-Range");
  if (ranged && (!ifRange || ifRange === obj.httpEtag)) {
    const offset = range[1] ? Number(range[1]) : Math.max(0, obj.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), obj.size - 1) : obj.size - 1;
    if (offset >= obj.size || end < offset) {
      return text("range not satisfiable", 416, { "Content-Range": `bytes */${obj.size}`, "Accept-Ranges": "bytes" });
    }
    const part = await bucket.get(key, {
      range: { offset, length: end - offset + 1 },
      onlyIf: new Headers({ "If-Match": obj.httpEtag }),
    });
    if (part?.body) {
      obj = part;
      bounds = { offset, end };
    }
  }
  // If the approved file was replaced between the metadata and ranged read,
  // send the full current file so a player cannot join two different versions.
  if (!head && !obj.body) obj = await bucket.get(key);
  if (!obj?.size) return text("not found", 404);
  const headers = {
    "Content-Type": "video/mp4",
    "Content-Length": String(bounds ? bounds.end - bounds.offset + 1 : obj.size),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex",
    ETag: obj.httpEtag,
    ...downloadHeaders,
  };
  if (bounds) headers["Content-Range"] = `bytes ${bounds.offset}-${bounds.end}/${obj.size}`;
  return new Response(head ? null : obj.body, { status: bounds ? 206 : 200, headers });
}

async function approvedVideoIds(bucket) {
  const ids = [];
  let cursor;
  do {
    const page = await bucket.list({ prefix: APPROVED_VIDEO_PREFIX, cursor });
    for (const { key, size } of page.objects) {
      const entry = /^(\d{5})\.mp4$/.exec(key.slice(APPROVED_VIDEO_PREFIX.length));
      if (entry && size > 0) ids.push(entry[1]);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return ids;
}

// Approved-video uploads use their own bearer token (VIDEO_UPLOAD_TOKEN), never the shared review password.
// The token reaches only approved-videos/<5-digit id>.mp4: read, create, replace with ?replace=1, and delete.
// The Worker sends no other prefix to R2 for it, so the token cannot touch art, metadata, or review data.
const MAX_VIDEO_BYTES = 64 * 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;

async function uploaderAllowed(header, env) {
  const want = env.VIDEO_UPLOAD_TOKEN;
  if (!want || want.length < 32 || !header?.startsWith("Bearer ")) return false;
  const [given, expected] = await Promise.all([digest(header.slice(7)), digest(want)]);
  return crypto.subtle.timingSafeEqual(given, expected);
}

// Passes the body through unchanged and fails the stream unless bytes 4-7 are "ftyp".
function mp4Check(state) {
  let head = new Uint8Array(0);
  return new TransformStream({
    transform(chunk, controller) {
      if (!state.mp4 && head.length < 8) {
        const next = new Uint8Array(Math.min(8, head.length + chunk.length));
        next.set(head);
        next.set(chunk.subarray(0, next.length - head.length), head.length);
        head = next;
        if (head.length === 8) {
          if (new TextDecoder().decode(head.subarray(4, 8)) !== "ftyp") { state.notMp4 = true; throw new Error("not an MP4"); }
          state.mp4 = true;
        }
      }
      controller.enqueue(chunk);
    },
    flush() {
      if (!state.mp4) { state.notMp4 = true; throw new Error("not an MP4"); }
    },
  });
}

async function approvedVideoUpload(req, env, id) {
  if (!(await uploaderAllowed(req.headers.get("Authorization"), env))) return text("Invalid upload token.", 401);
  const key = `${APPROVED_VIDEO_PREFIX}${id}.mp4`;
  if (req.method === "GET" || req.method === "HEAD") return await approvedVideo(req, env.ART, id, {});
  if (req.method === "DELETE") {
    await env.ART.delete(key);
    return json(JSON.stringify({ id, key, deleted: true }));
  }
  if (req.method !== "PUT") return text("method not allowed", 405, { Allow: "GET, HEAD, PUT, DELETE" });

  if ((req.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase() !== "video/mp4") return text("Content-Type must be video/mp4.", 415);
  const sha256 = (req.headers.get("X-Content-SHA256") || "").toLowerCase();
  if (!SHA256_HEX.test(sha256)) return text("X-Content-SHA256 must be the file's hex SHA-256.", 400);
  const declared = Number(req.headers.get("Content-Length"));
  if (!Number.isInteger(declared) || declared < 8 || !req.body) return text("Content-Length is required.", 411);
  if (declared > MAX_VIDEO_BYTES) return text("Video too large.", 413);
  const replace = new URL(req.url).searchParams.get("replace") === "1";
  const replaced = replace ? Boolean(await env.ART.head(key)) : false;

  // The body streams straight to R2, so memory stays flat. FixedLengthStream enforces the declared size,
  // R2 rejects the write if the SHA-256 differs, and a create-only write is conditional on the key being absent.
  // A failed check aborts the put, and R2 writes nothing.
  const state = {};
  const { readable, writable } = new FixedLengthStream(declared);
  const pump = req.body.pipeThrough(mp4Check(state)).pipeTo(writable).catch(() => {});
  const options = { httpMetadata: { contentType: "video/mp4" }, customMetadata: { sha256 }, sha256 };
  if (!replace) options.onlyIf = new Headers({ "If-None-Match": "*" });
  let obj;
  try {
    obj = await env.ART.put(key, readable, options);
  } catch {
    if (state.notMp4) return text("Not an MP4 file; nothing was written.", 415);
    return text("Upload rejected (length or SHA-256 mismatch); nothing was written.", 400);
  }
  if (!obj) return text(`approved-videos/${id}.mp4 already exists. Add ?replace=1 to overwrite it.`, 409);
  await pump;
  return json(JSON.stringify({ id, key, size: obj.size, etag: obj.httpEtag, sha256, replaced }), replaced ? 200 : 201);
}

function attachment(url, filename) {
  return url.searchParams.get("download") === "1"
    ? { "Content-Disposition": `attachment; filename="${filename}"` }
    : {};
}

function pngDownload(url, id, kind) {
  return attachment(url, `${id}__${kind}.png`);
}

const VERDICTS_SQL = `SELECT id, json_group_object(by_name, json_object('id', id, 'by', by_name, 'verdict', verdict, 'reasons', json(reasons), 'note', note, 'art_version', art_version, 'at', at)) AS people
  FROM reviews GROUP BY id`;
const TRIAGE_SQL = `SELECT COALESCE(json_group_object(id, json_object('id', id, 'status', status, 'by', by_name, 'at', at)), '{}') AS j FROM triage`;

const UPDATES_SQL = `SELECT COALESCE(json_group_object(id, json_object('tag', tag, 'kinds', json(kinds), 'at', at)), '{}') AS j FROM updates`;
const SELECTIONS_SQL = "SELECT seq, id, choice, source, at FROM background_selections WHERE seq IN (SELECT MAX(seq) FROM background_selections GROUP BY id)";
const selectionRevision = (id) => `COALESCE((SELECT MAX(seq) FROM background_selections WHERE id=${id}), 0)`;
const versionsMatch = (param) => `NOT EXISTS (
  SELECT 1 FROM json_each(${param}) AS viewed
  WHERE ${selectionRevision("json_extract(viewed.value, '$[0]')")} <> json_extract(viewed.value, '$[1]')
)`;

async function backgroundOptions(env) {
  const obj = await env.ART.get("meta/background-options.json");
  return obj ? obj.json() : null;
}

async function mageArt(env) {
  const obj = await env.ART.get("meta/mage-art.json");
  if (!obj || obj.size > 64 * 1024) return null;
  const art = await obj.json();
  if (typeof art?.revision !== "string" || !/^[0-9a-f]{16}$/.test(art.revision) ||
      !art.bases || typeof art.bases !== "object" || Array.isArray(art.bases)) return null;
  const bases = Object.fromEntries(Object.entries(art.bases).filter(([id, base]) =>
    ID.test(id) && typeof base === "string" && /^r\/[0-9a-f]{16}\/$/.test(base)));
  return { revision: art.revision, bases };
}

async function artHistory(env) {
  const obj = await env.ART.get("meta/art-history.json");
  if (!obj || obj.size > 64 * 1024) return null;
  const value = await obj.json();
  if (typeof value?.archive !== "string" || !OPTION_PAGE.test("/options/" + value.archive) ||
      !value.originals || typeof value.originals !== "object" || Array.isArray(value.originals)) return null;
  const originals = Object.fromEntries(Object.entries(value.originals).filter(([id, prefix]) =>
    ID.test(id) && typeof prefix === "string" && /^r\/[0-9a-f]{16}\/$/.test(prefix)));
  return { archive: value.archive, originals };
}

function reviewerBackgroundOptions(archive, name) {
  if (!archive) return null;
  const { ids, items, tag, previousReviews } = archive;
  const reviews = name && previousReviews && Object.hasOwn(previousReviews, name) ? previousReviews[name] : {};
  return { ids, items, tag, previousReviews: reviews };
}

const findItem = (state, id) => (Array.isArray(state) ? state : state.items).find((item) => item.id === id);

// Display words from wrangler.toml [vars]. The gallery has a default for each.
const config = (env) => Object.fromEntries(
  [["title", "SITE_TITLE"], ["noun", "ITEM_NOUN"], ["nouns", "ITEM_NOUNS"], ["artist", "ARTIST_NAME"], ["chosen", "CHOSEN_LABEL"], ["others", "OTHERS_LABEL"], ["othersTag", "OTHERS_TAG"]]
    .filter(([, v]) => env[v]).map(([k, v]) => [k, String(env[v])]),
);

async function data(env, name, reviewing) {
  // In R2, not in the Worker's assets, so that a delivery update needs no redeploy.
  const obj = await env.ART.get("meta/items.json");
  if (!obj) throw new Error("meta/items.json is missing");
  const queries = [UPDATES_SQL, SELECTIONS_SQL];
  if (reviewing) queries.push(VERDICTS_SQL, TRIAGE_SQL);
  const [items, backgrounds, animatedIds, mages, history, [u, selections, v, t]] = await Promise.all([
    obj.text(), backgroundOptions(env),
    approvedVideoIds(env.ART).catch(() => null),
    mageArt(env).catch(() => null),
    artHistory(env).catch(() => null),
    env.DB.batch(queries.map((sql) => env.DB.prepare(sql))),
  ]);
  const selected = Object.fromEntries(selections.results.map((row) => [row.id, row]));
  // A collection can exceed D1's single-value limit; each item's reviewers remain one bounded value.
  const verdicts = (v?.results ?? []).map((r) => `${JSON.stringify(r.id)}:${r.people}`).join(",");
  // Joined as text so that the Worker does not parse 5 MB of JSON on each load.
  return json(`{"me":${JSON.stringify(name)},"review_enabled":${reviewing},"catalog_version":${JSON.stringify(obj.httpEtag)},"config":${JSON.stringify(config(env))},"items":${items},"animated_ids":${JSON.stringify(animatedIds)},"mage_art":${JSON.stringify(mages)},"art_history":${JSON.stringify(history)},"verdicts":{${verdicts}},"triage":${t?.results[0].j ?? "{}"},"updates":${u.results[0].j},"background_options":${JSON.stringify(reviewerBackgroundOptions(backgrounds, reviewing ? name : null))},"background_selections":${JSON.stringify(selected)}}`);
}

async function selectBackground(env, name, batch, catalog, at) {
  if (name.toLowerCase() === (env.ARTIST_NAME || "Artist").toLowerCase()) return text("Reviewer access required.", 403);
  const { id, choice, background_version = 0 } = batch[0] ?? {};
  if (batch.length !== 1 || typeof id !== "string" || !ID.test(id) || !["previous", "delivered"].includes(choice)) return text("Invalid background choice.", 400);
  const [archive, state] = await Promise.all([backgroundOptions(env), catalog.json()]);
  const option = backgroundOption(findItem(state, id), archive);
  if (!option) return text("No matched background versions for this item.", 404);
  const source = option.delivered.v.combined;
  const selection = await env.DB.prepare(`INSERT INTO background_selections (id, choice, source, by_name, at)
    SELECT ?1, ?2, ?3, ?4, ?5 WHERE ${selectionRevision("?1")}=?6 RETURNING id, choice, source, at, seq`)
    .bind(id, choice, source, name, at, background_version).first();
  if (!selection) return text("The gallery changed. Reload before choosing.", 409);
  return json(JSON.stringify({ selection, catalog_version: catalog.httpEtag }));
}

async function save(req, env, path, name) {
  if (req.headers.get("Origin") !== new URL(req.url).origin) return text("bad origin", 403);
  let batch;
  try {
    batch = JSON.parse(await req.text());
    if (!Array.isArray(batch) || batch.length > MAX_BATCH) throw new Error("bad batch");
  } catch (e) {
    return json(JSON.stringify({ error: e.message }), 400);
  }
  const catalog = await (path === "/background" ? env.ART.get("meta/items.json") : env.ART.head("meta/items.json"));
  if (!catalog) return text("Art catalog unavailable.", 503);
  if (batch.some((r) => r?.catalog_version !== catalog.httpEtag)) return json('{"error":"Art changed. Reload the gallery before saving."}', 409);
  if (batch.some((r) => r.background_version !== undefined && (!Number.isSafeInteger(r.background_version) || r.background_version < 0))) {
    return json('{"error":"bad background version"}', 400);
  }
  const at = Math.floor(Date.now() / 1000);
  if (path === "/background") return selectBackground(env, name, batch, catalog, at);
  // All statements in the transaction check the same set of item revisions. A stale item cannot partially save a page.
  const viewed = JSON.stringify(batch.map((r) => [r.id, r.background_version ?? 0]));
  const stmts = [];
  for (const r of batch) {
    if (!ID.test(r?.id ?? "")) return json('{"error":"bad id"}', 400);
    if (path === "/triage") {
      if (!["send", "keep", "fixed", ""].includes(r.status)) return json('{"error":"bad status"}', 400);
      stmts.push(env.DB.prepare(`INSERT INTO triage (id, status, by_name, at)
        SELECT ?1, ?2, ?3, ?4 WHERE ${versionsMatch("?5")} ON CONFLICT(id) DO UPDATE SET status=?2, by_name=?3, at=?4`).bind(r.id, r.status, name, at, viewed));
    } else {
      if (!["ok", "flag", "clear"].includes(r.verdict)) return json('{"error":"bad verdict"}', 400);
      if (r.art_version !== undefined && (typeof r.art_version !== "string" || !/^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,80}:\d{1,16})?$/.test(r.art_version))) return json('{"error":"bad art version"}', 400);
      const reasons = JSON.stringify((Array.isArray(r.reasons) ? r.reasons : []).map((x) => String(x).slice(0, 60)));
      stmts.push(env.DB.prepare(`INSERT INTO reviews (id, by_name, verdict, reasons, note, at, art_version)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE ${versionsMatch("?8")}
        ON CONFLICT(id, by_name) DO UPDATE SET verdict=?3, reasons=?4, note=?5, at=?6, art_version=?7`).bind(r.id, name, r.verdict, reasons, String(r.note ?? "").slice(0, 500), at, r.art_version ?? "", viewed));
    }
  }
  if (stmts.length && (await env.DB.batch(stmts)).some((result) => result.meta.changes === 0)) return text("The gallery changed. Reload before saving.", 409);
  return json('{"ok":true}');
}

const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
// Stops a reviewer's note from running as a formula when the CSV opens in a spreadsheet.
// Leading whitespace counts too: a spreadsheet can skip it and still read the formula.
const cell = (s) => q(/^[\s=+\-@]/.test(s) ? `'${s}` : s);

async function exportCsv(env, artistOnly) {
  // Each item's last update is in meta/items.json. The D1 table holds updates from before that.
  const [state, archive, selections] = await Promise.all([
    env.ART.get("meta/items.json").then((obj) => obj ? obj.json() : []),
    backgroundOptions(env), env.DB.prepare(SELECTIONS_SQL).all(),
  ]);
  const items = new Map((Array.isArray(state) ? state : state.items).map((item) => [item.id, item]));
  const selected = Object.fromEntries(selections.results.map((row) => [row.id, row]));
  const { results } = await env.DB.prepare(
    "SELECT r.id, r.by_name, r.verdict, r.at, r.art_version, r.reasons, r.note, COALESCE(t.status, '') AS status, t.at AS triage_at, COALESCE(u.tag, '') AS updated, u.at AS update_at FROM reviews r LEFT JOIN triage t ON t.id = r.id LEFT JOIN updates u ON u.id = r.id WHERE r.verdict = 'flag' ORDER BY r.id",
  ).all();
  const byId = new Map();
  for (const r of results) {
    if (!byId.has(r.id)) byId.set(r.id, []);
    byId.get(r.id).push(r);
  }
  const rows = ["ID,file,what to fix,notes,flagged by,status,last updated in"];
  for (const [id, flags] of byId) {
    const item = items.get(id);
    const update = item?.upd ?? (flags[0].updated ? { tag: flags[0].updated, at: flags[0].update_at } : undefined);
    const selectedUpdate = backgroundReviewUpdate(backgroundSelection(item, archive, selected), update);
    const status = reviewStatus(flags, selectedUpdate, { status: flags[0].status, at: flags[0].triage_at });
    if (artistOnly && status !== "send") continue;
    const reasons = [...new Set(flags.flatMap((f) => JSON.parse(f.reasons)))].sort().join("; ");
    const notes = flags.filter((f) => f.note).map((f) => `${f.by_name}: ${f.note}`).join(" | ");
    rows.push([id, `Images/ID${id}/${id}__combined.png`, cell(reasons), cell(notes), cell(flags.map((f) => f.by_name).join(", ")), status === "rereview" ? "needs re-review" : status, cell(update?.tag ?? "")].join(","));
  }
  const file = artistOnly ? "artist-fixes.csv" : "flagged.csv";
  return text(rows.join("\r\n") + "\r\n", 200, { "Content-Type": "text/csv", "Content-Disposition": `attachment; filename=${file}` });
}

export default {
  async fetch(req, env) {
    try {
      const url = new URL(req.url);
      // ALLOW_HTTP is set only in the local test's .dev.vars. It skips this redirect and never the password.
      if (url.protocol === "http:" && !env.ALLOW_HTTP) {
        url.protocol = "https:";
        return Response.redirect(url, 301);
      }
      const upload = ANIMATION.exec(url.pathname);
      if (upload && req.headers.get("Authorization")?.startsWith("Bearer ")) return await approvedVideoUpload(req, env, upload[1]);
      const name = await reviewerName(req.headers.get("Authorization"), env);
      if (!name) return text("Enter your name and the review password.", 401, { "WWW-Authenticate": `Basic realm="${String(env.SITE_TITLE || "Art review").replace(/[\x00-\x1f\x7f"\\]/g, "")}", charset="UTF-8"` });

      const path = url.pathname;
      const reviewing = env.REVIEW_ENABLED === true || env.REVIEW_ENABLED === "true";
      if (req.method === "POST" && ["/verdict", "/triage", "/background"].includes(path)) {
        return reviewing ? await save(req, env, path, name) : text("Review mode is disabled.", 403);
      }
      const video = ANIMATION.exec(path);
      if (video && (req.method === "GET" || req.method === "HEAD")) {
        const id = video[1];
        return await approvedVideo(req, env.ART, id, attachment(url, `${id}__animation.mp4`));
      }
      if (req.method !== "GET") return text("not found", 404);
      if (path === "/") {
        const page = await env.ASSETS.fetch(new URL("/gallery.html", url));
        return new Response(page.body, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
      }
      if (path === "/review-state.mjs") {
        const script = await env.ASSETS.fetch(new URL(path, url));
        return new Response(script.body, { status: script.status, headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
      }
      if (path === "/data") return await data(env, name, reviewing);
      if (path === "/flagged.csv" || path === "/artist.csv") {
        return reviewing ? await exportCsv(env, path === "/artist.csv") : text("Review mode is disabled.", 403);
      }
      let m;
      if ((m = OPTION_PAGE.exec(path))) {
        return await object(req, env, `meta/option-deliveries/${m[1]}.html`, "text/html; charset=utf-8", {
          "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          "X-Content-Type-Options": "nosniff",
        });
      }
      if ((m = MAGE_ART.exec(path))) {
        if (m[3] === "webp") return await object(req, env, m[1], "image/webp");
        const filename = m[2] ? `${m[2]}__combined_with_symbols.png` : "mage-symbols.png";
        return await object(req, env, m[1], "image/png", attachment(url, filename));
      }
      if ((m = THUMB.exec(path))) return await object(req, env, `thumbs/${m[1]}_${m[2]}.webp`, "image/webp");
      if ((m = FULL.exec(path))) return await object(req, env, `Images/ID${m[1]}/${m[1]}__${m[2]}.png`, "image/png", pngDownload(url, m[1], m[2]));
      if ((m = VERSIONED.exec(path))) {
        if (m[2]) return await object(req, env, m[1], "image/png", pngDownload(url, m[2], m[3]));
        return await object(req, env, m[1], "image/webp");
      }
      return text("not found", 404);
    } catch (e) {
      console.error(e);
      return text("Server error.", 500);
    }
  },
};
