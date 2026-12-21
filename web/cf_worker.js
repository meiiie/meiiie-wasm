const EXACT_FILES = {
  "/": { key: "wasm_aurora/index.html", type: "text/html; charset=utf-8", cache: "no-cache, must-revalidate", noCache: true },
  "/index.html": { key: "wasm_aurora/index.html", type: "text/html; charset=utf-8", cache: "no-cache, must-revalidate", noCache: true },
  "/app": { key: "wasm_aurora/index.html", type: "text/html; charset=utf-8", cache: "no-cache, must-revalidate", noCache: true },
  "/app/": { key: "wasm_aurora/index.html", type: "text/html; charset=utf-8", cache: "no-cache, must-revalidate", noCache: true },
  "/favicon.ico": { key: "wasm_aurora/favicon.ico", type: "image/x-icon", cache: "public, max-age=604800" },
  "/manifest.webmanifest": { key: "wasm_aurora/manifest.webmanifest", type: "application/manifest+json; charset=utf-8", cache: "public, max-age=86400" },
  "/meiiie.wasm": { key: "wasm/meiiie.wasm", type: "application/wasm", cache: "public, max-age=300" },
  "/tokenizer.json": { key: "wasm/tokenizer.json", type: "application/json; charset=utf-8", cache: "public, max-age=86400" },
  "/meiiie_1b_v4_q8.mbin": {
    key: "wasm/meiiie_1b_v4_q8.mbin",
    type: "application/octet-stream",
    cache: "public, max-age=31536000, immutable",
    large: true,
  },
  "/meiiie_1b_v4_q4.mbin": {
    key: "wasm/meiiie_1b_v4_q4.mbin",
    type: "application/octet-stream",
    cache: "public, max-age=31536000, immutable",
    large: true,
  },
};

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".wasm": "application/wasm",
};

function resolveAsset(pathname) {
  if (EXACT_FILES[pathname]) return EXACT_FILES[pathname];
  if (pathname.startsWith("/app/")) {
    const rel = pathname.slice("/app/".length);
    if (!rel || rel.includes("..") || rel.includes("\\") || rel.startsWith("/")) return null;
    const dot = rel.lastIndexOf(".");
    const ext = dot >= 0 ? rel.slice(dot).toLowerCase() : "";
    const type = MIME_BY_EXT[ext];
    if (!type) return null;
    const immutable = ext === ".woff2" || ext === ".png" || ext === ".ico";
    return {
      key: `wasm_aurora/${rel}`,
      type,
      cache: immutable ? "public, max-age=31536000, immutable" : "public, max-age=300",
      large: false,
    };
  }
  return null;
}

function baseHeaders(entry, obj, range) {
  const headers = new Headers();
  headers.set("Content-Type", entry.type);
  headers.set("Cache-Control", entry.cache);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, ETag, Accept-Ranges");
  if (obj.httpEtag) headers.set("ETag", obj.httpEtag);
  if (range && typeof range.offset === "number" && typeof range.length === "number") {
    const start = range.offset;
    const end = start + range.length - 1;
    headers.set("Content-Range", `bytes ${start}-${end}/${obj.size}`);
    headers.set("Content-Length", String(range.length));
  } else {
    headers.set("Content-Length", String(obj.size));
  }
  return headers;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "Range, If-None-Match",
          "Access-Control-Max-Age": "86400",
        },
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const url = new URL(request.url);
    const entry = resolveAsset(url.pathname);
    if (!entry) {
      return new Response("Not Found", { status: 404 });
    }

    if (request.method === "HEAD") {
      const head = await env.WEIGHTS.head(entry.key);
      if (!head) return new Response("Not Found", { status: 404 });
      return new Response(null, { status: 200, headers: baseHeaders(entry, head, null) });
    }

    const hasRange = request.headers.has("range");
    if (!entry.large && !entry.noCache && !hasRange) {
      const cacheKey = new Request(url.toString(), { method: "GET" });
      const hit = await caches.default.match(cacheKey);
      if (hit) return hit;
      const obj = await env.WEIGHTS.get(entry.key);
      if (!obj) return new Response("Not Found", { status: 404 });
      const resp = new Response(obj.body, { status: 200, headers: baseHeaders(entry, obj, null) });
      ctx.waitUntil(caches.default.put(cacheKey, resp.clone()));
      return resp;
    }

    const obj = await env.WEIGHTS.get(entry.key, hasRange ? { range: request.headers } : undefined);
    if (!obj) return new Response("Not Found", { status: 404 });
    const isPartial = Boolean(hasRange && obj.range && typeof obj.range.length === "number" && obj.range.length < obj.size);
    return new Response(obj.body, {
      status: isPartial ? 206 : 200,
      headers: baseHeaders(entry, obj, isPartial ? obj.range : null),
    });
  },
};
