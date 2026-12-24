import { DurableObject } from "cloudflare:workers";

const SHOTS = 6;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY = 4_000_000;
const MAX_PHOTO = 900_000;
const PAPERS = ["black", "white", "blue", "pink"];
const FILMS = ["mono", "colour", "warm"];
const PHOTO = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/;

/** One photo strip. Deletes itself 7 days after it was started. */
export class Booth extends DurableObject {
  async create({ photos, name, paper, film, token }) {
    const now = Date.now();
    await this.ctx.storage.put("meta", {
      hostName: name, friendName: "", paper, film, token,
      createdAt: now, expiresAt: now + KEEP_MS, done: false,
    });
    await this.#putPhotos("a", photos);
    await this.ctx.storage.setAlarm(now + KEEP_MS);
  }

  async status() {
    const meta = await this.ctx.storage.get("meta");
    return meta ? { done: meta.done } : null;
  }

  async read() {
    const meta = await this.ctx.storage.get("meta");
    if (!meta) return null;
    const { token, ...open } = meta;
    return {
      ...open,
      a: await this.#getPhotos("a"),
      b: meta.done ? await this.#getPhotos("b") : null,
    };
  }

  async finish({ photos, name }) {
    const meta = await this.ctx.storage.get("meta");
    if (!meta) return "missing";
    if (meta.done) return "taken";
    await this.#putPhotos("b", photos);
    await this.ctx.storage.put("meta", { ...meta, friendName: name, done: true });
    return "ok";
  }

  async remove(token) {
    const meta = await this.ctx.storage.get("meta");
    if (!meta) return "missing";
    if (meta.token !== token) return "forbidden";
    await this.#wipe();
    return "ok";
  }

  async alarm() {
    await this.#wipe();
  }

  async #wipe() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // One key per photo: a single stored value may not exceed 2 MB.
  async #putPhotos(side, photos) {
    for (let i = 0; i < photos.length; i++) await this.ctx.storage.put(`${side}${i}`, photos[i]);
  }

  async #getPhotos(side) {
    const out = [];
    for (let i = 0; i < SHOTS; i++) out.push(await this.ctx.storage.get(`${side}${i}`));
    return out;
  }
}

// The page is also served from GitHub Pages, which calls this worker from another address.
const PAGE_ORIGIN = "https://zarifzakwan-jpg.github.io";
const HEADERS = {
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": PAGE_ORIGIN,
  "Access-Control-Allow-Methods": "GET, POST, DELETE",
  "Access-Control-Allow-Headers": "Content-Type, X-Host-Token",
  "Access-Control-Max-Age": "86400",
};
const json = (data, status = 200) => Response.json(data, { status, headers: HEADERS });

function randomId(length) {
  const letters = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 56, no lookalikes
  let id = "";
  while (id.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length))) {
      if (byte < 224 && id.length < length) id += letters[byte % 56]; // 224 = 4 * 56, so no bias
    }
  }
  return id;
}

async function readUpload(request) {
  if (Number(request.headers.get("Content-Length") || 0) > MAX_BODY) return null;
  const text = await request.text();
  if (text.length > MAX_BODY) return null;
  let body;
  try { body = JSON.parse(text); } catch { return null; }
  const { photos } = body ?? {};
  if (!Array.isArray(photos) || photos.length !== SHOTS) return null;
  if (!photos.every((p) => typeof p === "string" && p.length < MAX_PHOTO && PHOTO.test(p))) return null;
  return {
    photos,
    name: typeof body.name === "string" ? body.name.trim().slice(0, 18) : "",
    paper: PAPERS.includes(body.paper) ? body.paper : "black",
    film: FILMS.includes(body.film) ? body.film : "mono",
  };
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const method = request.method;
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: HEADERS });

    if (method === "POST") {
      const ip = request.headers.get("CF-Connecting-IP") ?? "local";
      const { success } = await env.UPLOADS.limit({ key: ip });
      if (!success) return json({ error: "busy" }, 429);
    }

    if (pathname === "/api/booth" && method === "POST") {
      const upload = await readUpload(request);
      if (!upload) return json({ error: "bad-photos" }, 400);
      const id = randomId(16);
      const token = randomId(24);
      await env.BOOTH.get(env.BOOTH.idFromName(id)).create({ ...upload, token });
      return json({ id, token }, 201);
    }

    const match = pathname.match(/^\/api\/booth\/([A-Za-z0-9]{16})(?:\/(status|finish))?$/);
    if (!match) return json({ error: "missing" }, 404);
    const booth = env.BOOTH.get(env.BOOTH.idFromName(match[1]));
    const action = match[2];

    if (method === "GET" && action !== "finish") {
      const data = action === "status" ? await booth.status() : await booth.read();
      return data ? json(data) : json({ error: "missing" }, 404);
    }
    if (method === "POST" && action === "finish") {
      const upload = await readUpload(request);
      if (!upload) return json({ error: "bad-photos" }, 400);
      const result = await booth.finish(upload);
      return json({ result }, { ok: 200, taken: 409, missing: 404 }[result]);
    }
    if (method === "DELETE" && !action) {
      const result = await booth.remove(request.headers.get("X-Host-Token") ?? "");
      return json({ result }, { ok: 200, forbidden: 403, missing: 404 }[result]);
    }
    return json({ error: "method" }, 405);
  },
};
