const ALLOWLIST = {
  "/": { key: "wasm/index.html", type: "text/html; charset=utf-8", cache: "public, max-age=180" },
  "/index.html": { key: "wasm/index.html", type: "text/html; charset=utf-8", cache: "public, max-age=180" },
  "/app.css": { key: "wasm/app.css", type: "text/css; charset=utf-8", cache: "public, max-age=300" },
  "/app.js": { key: "wasm/app.js", type: "application/javascript; charset=utf-8", cache: "public, max-age=300" },
  "/worker.js": { key: "wasm/worker.js", type: "application/javascript; charset=utf-8", cache: "public, max-age=300" },
  "/tokenizer.js": { key: "wasm/tokenizer.js", type: "application/javascript; charset=utf-8", cache: "public, max-age=300" },
  "/meiiie.wasm": { key: "wasm/meiiie.wasm", type: "application/wasm", cache: "public, max-age=86400" },
  "/tokenizer.json": { key: "wasm/tokenizer.json", type: "application/json; charset=utf-8", cache: "public, max-age=86400" },
  "/assets/favicon.ico": { key: "wasm/assets/favicon.ico", type: "image/x-icon", cache: "public, max-age=604800" },
  "/favicon.ico": { key: "wasm/assets/favicon.ico", type: "image/x-icon", cache: "public, max-age=604800" },
  "/assets/icon-192.png": { key: "wasm/assets/icon-192.png", type: "image/png", cache: "public, max-age=604800" },
  "/assets/icon.svg": { key: "wasm/assets/icon.svg", type: "image/svg+xml", cache: "public, max-age=604800" },
  "/assets/bevietnampro-400-latin.woff2": { key: "wasm/assets/bevietnampro-400-latin.woff2", type: "font/woff2", cache: "public, max-age=31536000, immutable" },
  "/assets/bevietnampro-400-vietnamese.woff2": { key: "wasm/assets/bevietnampro-400-vietnamese.woff2", type: "font/woff2", cache: "public, max-age=31536000, immutable" },
  "/assets/bevietnampro-600-latin.woff2": { key: "wasm/assets/bevietnampro-600-latin.woff2", type: "font/woff2", cache: "public, max-age=31536000, immutable" },
  "/assets/bevietnampro-600-vietnamese.woff2": { key: "wasm/assets/bevietnampro-600-vietnamese.woff2", type: "font/woff2", cache: "public, max-age=31536000, immutable" },
  "/assets/bevietnampro-700-latin.woff2": { key: "wasm/assets/bevietnampro-700-latin.woff2", type: "font/woff2", cache: "public, max-age=31536000, immutable" },
  "/assets/bevietnampro-700-vietnamese.woff2": { key: "wasm/assets/bevietnampro-700-vietnamese.woff2", type: "font/woff2", cache: "public, max-age=31536000, immutable" },
  "/meiiie_1b_v4_q4.mbin": {
    key: "wasm/meiiie_1b_v4_q4.mbin",
    type: "application/octet-stream",
    cache: "public, max-age=31536000, immutable",
    large: true,
  },
};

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
    const entry = ALLOWLIST[url.pathname];
    if (!entry) {
      return new Response("Not Found", { status: 404 });
    }

    if (request.method === "HEAD") {
      const head = await env.WEIGHTS.head(entry.key);
      if (!head) return new Response("Not Found", { status: 404 });
      return new Response(null, { status: 200, headers: baseHeaders(entry, head, null) });
    }

    const hasRange = request.headers.has("range");
    if (!entry.large && !hasRange) {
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
