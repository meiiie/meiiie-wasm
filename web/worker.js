import { MeiiieTokenizer } from "./tokenizer.js";

const CACHE_NAME = "meiiie-1b-v4-q8-chunks-v1";
const OLD_CACHE_NAMES = ["meiiie-1b-v4-q4-chunks-v1"];
const CHUNK_PREFIX = "/__meiiie_cache__/meiiie_1b_v4_q8_v1/part-";
const CHUNK_SIZE = 16 * 1024 * 1024;
const EXPECTED_WEIGHT_BYTES = 1116524704;
const EXPECTED_MAGIC = "MEIIIE01";
const SIMD_PROBE_WASM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
  0x03, 0x02, 0x01, 0x00,
  0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0x0b,
]);
const TURN_LEAK_RE = /\n\s*(?:Người\s+đối\s+diện|Mình\s+(?:đáp|nghĩ|trả\s+lời)|Bạn\s+(?:nói|hỏi)|(?:Anh|Cô)\s+ấy\s+(?:đáp|hỏi|nói))/i;
const SELF_GREETING_VOCATIVE_RE = /(?:^|[\s,!.?])(?:chào(?:\s+(?:bạn|cậu|anh|chị|em|mọi\s+người|buổi\s+(?:sáng|trưa|chiều|tối)))?|xin\s+chào|hello|hi|trò\s+chuyện\s+(?:cùng|với)|nói\s+chuyện\s+(?:cùng|với)|gặp|cùng|với)[\s,!:]*$/i;
const PUNCT_SPAM_TAIL_RE = /(['"`.,;:!?~^*_=\-/\\|])\1{3,}\s*$/;

let wasm = null;
let mem = null;
let modelPtr = 0;
let weightsPtr = 0;
let st0 = 0;
let st1 = 0;
let lgPtr0 = 0;
let lgPtr1 = 0;
let vocabSize = 0;
let maxSeqLen = 0;
let activeKvLen = 1024;
let tok = null;
let quoteStopIds = [];
let selfNameStarterIds = [];
let nonWordIds = new Set();

let initInFlight = false;
let genInFlight = false;
let downloadAbort = null;
let genAbort = false;

function chunkCacheKey(index) {
  return `${CHUNK_PREFIX}${String(index).padStart(2, "0")}`;
}

function makeWasiImports() {
  return {
    wasi_snapshot_preview1: {
      proc_exit: (code) => { throw new Error(`WASM proc_exit(${code})`); },
      fd_write: (_fd, iovsPtr, iovsLen, nwrittenPtr) => {
        const dv = new DataView(mem.buffer);
        let total = 0;
        for (let i = 0; i < iovsLen; i++) total += dv.getUint32(iovsPtr + i * 8 + 4, true);
        dv.setUint32(nwrittenPtr, total, true);
        return 0;
      },
      fd_read: () => 8,
      fd_close: () => 0,
      fd_seek: () => 0,
      fd_fdstat_get: () => 0,
      environ_sizes_get: (c, s) => {
        const dv = new DataView(mem.buffer);
        dv.setUint32(c, 0, true);
        dv.setUint32(s, 0, true);
        return 0;
      },
      environ_get: () => 0,
      args_sizes_get: (c, s) => {
        const dv = new DataView(mem.buffer);
        dv.setUint32(c, 0, true);
        dv.setUint32(s, 0, true);
        return 0;
      },
      args_get: () => 0,
      clock_time_get: (_id, _prec, outPtr) => {
        const dv = new DataView(mem.buffer);
        dv.setBigUint64(outPtr, BigInt(Math.floor(performance.now() * 1e6)), true);
        return 0;
      },
      random_get: (bufPtr, len) => {
        crypto.getRandomValues(new Uint8Array(mem.buffer, bufPtr, len));
        return 0;
      },
    },
  };
}

function freeWasmAllocations() {
  if (!wasm) return;
  if (st0) { wasm.meiiie_state_destroy(st0); st0 = 0; }
  if (st1) { wasm.meiiie_state_destroy(st1); st1 = 0; }
  if (modelPtr) { wasm.meiiie_destroy(modelPtr); modelPtr = 0; }
  if (lgPtr0) { wasm.meiiie_free(lgPtr0); lgPtr0 = 0; }
  if (lgPtr1) { wasm.meiiie_free(lgPtr1); lgPtr1 = 0; }
  if (weightsPtr) { wasm.meiiie_free(weightsPtr); weightsPtr = 0; }
}

async function probeStatus() {
  const simdSupported = typeof WebAssembly === "object" && WebAssembly.validate(SIMD_PROBE_WASM);
  const totalParts = Math.ceil(EXPECTED_WEIGHT_BYTES / CHUNK_SIZE);
  let cachedParts = 0;
  let cachedBytes = 0;
  let cacheApiAvailable = typeof caches !== "undefined";
  if (cacheApiAvailable) {
    try {
      for (const oldName of OLD_CACHE_NAMES) {
        try { await caches.delete(oldName); } catch (_) {}
      }
      const cache = await caches.open(CACHE_NAME);
      for (let i = 0; i < totalParts; i++) {
        const match = await cache.match(chunkCacheKey(i));
        if (match) {
          const expLen = Math.min(CHUNK_SIZE, EXPECTED_WEIGHT_BYTES - i * CHUNK_SIZE);
          const cl = Number(match.headers.get("content-length") || 0);
          if (cl === expLen) {
            cachedParts++;
            cachedBytes += expLen;
          }
        }
      }
    } catch (_) {
      cacheApiAvailable = false;
    }
  }
  let quotaBytes = 0;
  let usageBytes = 0;
  if (navigator.storage && typeof navigator.storage.estimate === "function") {
    try {
      const est = await navigator.storage.estimate();
      quotaBytes = Number(est.quota || 0);
      usageBytes = Number(est.usage || 0);
    } catch (_) {}
  }
  self.postMessage({
    type: "probe_result",
    simdSupported,
    cacheApiAvailable,
    totalBytes: EXPECTED_WEIGHT_BYTES,
    totalParts,
    cachedParts,
    cachedBytes,
    fullyCached: cachedParts === totalParts,
    ready: Boolean(modelPtr),
    quotaBytes,
    usageBytes,
  });
}

async function fetchRangeWithRetry(url, start, end, signal, onChunkBytes) {
  const expected = end - start + 1;
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    try {
      const resp = await fetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
        cache: "no-store",
        signal,
      });
      if (resp.status !== 206 && resp.status !== 200) {
        throw new Error(`HTTP ${resp.status} tại byte ${start}-${end}`);
      }
      if (resp.status === 200 && start > 0) {
        throw new Error("Máy chủ không hỗ trợ HTTP 206 Range cho tải tiếp.");
      }
      const out = new Uint8Array(expected);
      const reader = resp.body.getReader();
      let off = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (off + value.byteLength > expected) {
          const take = expected - off;
          if (take > 0) {
            out.set(value.subarray(0, take), off);
            off += take;
            onChunkBytes(take);
          }
          try { await reader.cancel(); } catch (_) {}
          break;
        }
        out.set(value, off);
        off += value.byteLength;
        onChunkBytes(value.byteLength);
      }
      if (off !== expected) {
        throw new Error(`Mảnh tải thiếu byte (${off}/${expected})`);
      }
      return out;
    } catch (err) {
      if (err && err.name === "AbortError") throw err;
      lastErr = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
      }
    }
  }
  throw lastErr || new Error("Lỗi mạng khi tải trọng số.");
}

async function initEngine({ wasmUrl, tokenizerUrl, weightsUrl, maxKvLen }) {
  if (modelPtr) {
    self.postMessage({
      type: "ready",
      vocabSize,
      maxSeqLen: activeKvLen,
      sizeMb: (EXPECTED_WEIGHT_BYTES / (1024 * 1024)).toFixed(1),
      fromCache: true,
      initMs: 0,
    });
    return;
  }
  if (initInFlight) return;
  initInFlight = true;
  downloadAbort = new AbortController();
  const signal = downloadAbort.signal;

  try {
    if (typeof WebAssembly !== "object" || !WebAssembly.validate(SIMD_PROBE_WASM)) {
      throw new Error("Trình duyệt này chưa hỗ trợ WebAssembly SIMD128 (cần Chrome 91+, Edge 91+, Firefox 89+ hoặc Safari 16.4+).");
    }

    self.postMessage({ type: "status", stage: "init", message: "Đang nạp nhân WASM SIMD128 (96.6 KB) và bộ tách từ..." });
    const [tokRes, wasmRes, headRes] = await Promise.all([
      fetch(tokenizerUrl, { signal }),
      fetch(wasmUrl, { signal }),
      fetch(weightsUrl, { method: "HEAD", signal }).catch(() => null),
    ]);
    if (!tokRes.ok) throw new Error(`Không tải được tokenizer (${tokRes.status})`);
    if (!wasmRes.ok) throw new Error(`Không tải được meiiie.wasm (${wasmRes.status})`);

    const remoteSize = headRes && headRes.ok ? Number(headRes.headers.get("content-length") || 0) : 0;
    const totalBytes = remoteSize > 0 ? remoteSize : EXPECTED_WEIGHT_BYTES;
    const totalParts = Math.ceil(totalBytes / CHUNK_SIZE);

    tok = new MeiiieTokenizer(await tokRes.json());
    quoteStopIds = [];
    nonWordIds = new Set();
    for (let i = 0; i < tok.idToToken.length; i++) {
      const pieceRaw = tok.decode([i], false);
      if (pieceRaw.includes('"') || pieceRaw.includes("\u201d")) quoteStopIds.push(i);
      const pieceClean = tok.decode([i], true);
      if (!/[\p{L}\p{N}]/u.test(pieceClean)) nonWordIds.add(i);
    }
    const protectedStarters = new Set();
    for (const safe of [" Mình", "Mình", " mình", "mình", " Mọi", "Mọi"]) {
      const ids = tok.encode(safe);
      if (ids.length) protectedStarters.add(ids[0]);
    }
    const selfBanSet = new Set();
    for (const cand of [" Meiiie", " meiiie", "Meiiie", "meiiie", " Mei", " mei"]) {
      const ids = tok.encode(cand);
      if (ids.length && !protectedStarters.has(ids[0])) selfBanSet.add(ids[0]);
    }
    selfNameStarterIds = Array.from(selfBanSet);

    let cache = null;
    try { cache = await caches.open(CACHE_NAME); } catch (_) {}

    let loadedBytes = 0;
    let netBytes = 0;
    let cachedPartsHit = 0;
    const tNetStart = performance.now();
    let lastEmit = 0;

    const emitProgress = (partIdx, fromCacheNow, force = false) => {
      const now = performance.now();
      if (!force && now - lastEmit < 100) return;
      lastEmit = now;
      const elapsedSec = Math.max((now - tNetStart) / 1000, 0.05);
      const speedBps = netBytes > 0 ? netBytes / elapsedSec : 0;
      const remBytes = Math.max(0, totalBytes - loadedBytes);
      const etaSec = speedBps > 1024 ? Math.ceil(remBytes / speedBps) : null;
      self.postMessage({
        type: "progress",
        loaded: loadedBytes,
        total: totalBytes,
        part: partIdx,
        totalParts,
        cachedParts: cachedPartsHit,
        speedMb: Number((speedBps / (1024 * 1024)).toFixed(1)),
        etaSec,
        fromCacheNow,
      });
    };

    if (cache) {
      for (let i = 0; i < totalParts; i++) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        const start = i * CHUNK_SIZE;
        const end = Math.min(totalBytes - 1, start + CHUNK_SIZE - 1);
        const expLen = end - start + 1;
        const key = chunkCacheKey(i);

        let hitCache = false;
        try {
          const cachedResp = await cache.match(key);
          if (cachedResp) {
            const cl = Number(cachedResp.headers.get("content-length") || 0);
            if (cl === expLen) {
              if (i === 0) {
                const headBuf = new Uint8Array(await cachedResp.arrayBuffer());
                const magic = new TextDecoder().decode(headBuf.subarray(0, 8));
                if (magic !== EXPECTED_MAGIC) {
                  try { await cache.delete(key); } catch (_) {}
                } else {
                  hitCache = true;
                }
              } else {
                hitCache = true;
              }
            }
          }
        } catch (_) {}

        if (hitCache) {
          cachedPartsHit++;
          loadedBytes += expLen;
          emitProgress(i + 1, true, i === totalParts - 1 || i === 0);
          continue;
        }

        let partReceived = 0;
        const baseLoaded = loadedBytes;
        let chunk = await fetchRangeWithRetry(weightsUrl, start, end, signal, (delta) => {
          partReceived += delta;
          loadedBytes = baseLoaded + partReceived;
          netBytes += delta;
          emitProgress(i + 1, false, false);
        });
        loadedBytes = baseLoaded + expLen;
        if (i === 0) {
          const magic = new TextDecoder().decode(chunk.subarray(0, 8));
          if (magic !== EXPECTED_MAGIC) {
            throw new Error(`Tệp trọng số hỏng định dạng (magic=${magic}, kỳ vọng ${EXPECTED_MAGIC}).`);
          }
        }
        try {
          await cache.put(
            key,
            new Response(chunk, {
              headers: {
                "Content-Type": "application/octet-stream",
                "Content-Length": String(expLen),
              },
            })
          );
        } catch (ce) {
          cache = null;
          chunk = null;
          throw new Error(`Không lưu được mảnh ${i + 1}/${totalParts} vào bộ nhớ đệm (${ce && ce.message ? ce.message : ce}).`);
        }
        chunk = null;
        emitProgress(i + 1, false, i === totalParts - 1);
      }

      self.postMessage({ type: "status", stage: "parse", message: `Đang nạp ${(totalBytes / (1024 * 1024)).toFixed(1)} MB (Q8 nguyên bản) vào WASM...` });
      if (!wasm) {
        const wasmBytes = await wasmRes.arrayBuffer();
        const inst = await WebAssembly.instantiate(wasmBytes, makeWasiImports());
        wasm = inst.instance.exports;
        mem = wasm.memory;
        if (typeof wasm._initialize === "function") wasm._initialize();
      }
      freeWasmAllocations();
      weightsPtr = wasm.meiiie_alloc(totalBytes);
      if (!weightsPtr) {
        throw new Error(`Trình duyệt không cấp phát đủ ~1.14 GB bộ nhớ WASM cho bản Q8 nguyên bản. Đủ ${totalParts}/${totalParts} mảnh đã lưu sẵn; hãy đóng bớt tab hoặc mở trên máy tính.`);
      }
      for (let i = 0; i < totalParts; i++) {
        const start = i * CHUNK_SIZE;
        const end = Math.min(totalBytes - 1, start + CHUNK_SIZE - 1);
        const expLen = end - start + 1;
        const cachedResp = await cache.match(chunkCacheKey(i));
        if (!cachedResp) throw new Error(`Thiếu mảnh cache ${i + 1}/${totalParts}. Hãy bấm Tải tiếp.`);
        const ab = await cachedResp.arrayBuffer();
        if (ab.byteLength !== expLen) {
          try { await cache.delete(chunkCacheKey(i)); } catch (_) {}
          throw new Error(`Mảnh cache ${i + 1}/${totalParts} sai kích thước. Hãy bấm Tải tiếp.`);
        }
        new Uint8Array(mem.buffer, weightsPtr + start, expLen).set(new Uint8Array(ab));
      }
    } else {
      if (!wasm) {
        const wasmBytes = await wasmRes.arrayBuffer();
        const inst = await WebAssembly.instantiate(wasmBytes, makeWasiImports());
        wasm = inst.instance.exports;
        mem = wasm.memory;
        if (typeof wasm._initialize === "function") wasm._initialize();
      }
      freeWasmAllocations();
      weightsPtr = wasm.meiiie_alloc(totalBytes);
      if (!weightsPtr) {
        throw new Error("Trình duyệt không cấp phát đủ ~1.14 GB bộ nhớ WASM cho bản Q8 nguyên bản. Hãy đóng bớt tab hoặc mở trên máy tính.");
      }
      for (let i = 0; i < totalParts; i++) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        const start = i * CHUNK_SIZE;
        const end = Math.min(totalBytes - 1, start + CHUNK_SIZE - 1);
        const expLen = end - start + 1;
        let partReceived = 0;
        const baseLoaded = loadedBytes;
        let chunk = await fetchRangeWithRetry(weightsUrl, start, end, signal, (delta) => {
          partReceived += delta;
          loadedBytes = baseLoaded + partReceived;
          netBytes += delta;
          emitProgress(i + 1, false, false);
        });
        loadedBytes = baseLoaded + expLen;
        if (i === 0) {
          const magic = new TextDecoder().decode(chunk.subarray(0, 8));
          if (magic !== EXPECTED_MAGIC) {
            throw new Error(`Tệp trọng số hỏng định dạng (magic=${magic}, kỳ vọng ${EXPECTED_MAGIC}).`);
          }
        }
        new Uint8Array(mem.buffer, weightsPtr + start, expLen).set(chunk);
        chunk = null;
        emitProgress(i + 1, false, i === totalParts - 1);
      }
    }

    self.postMessage({ type: "status", stage: "parse", message: "Đang dựng đồ thị Meiiie-1B v4 và cấp phát KV-cache..." });
    const tParse = performance.now();
    modelPtr = wasm.meiiie_load_buffer(weightsPtr, totalBytes, 1);
    if (!modelPtr) {
      freeWasmAllocations();
      throw new Error("Không khởi tạo được mô hình Meiiie-1B v4 trong WASM.");
    }
    vocabSize = wasm.meiiie_vocab_size(modelPtr);
    maxSeqLen = wasm.meiiie_max_seq_len(modelPtr);
    activeKvLen = Math.min(maxKvLen || 1024, maxSeqLen);
    st0 = wasm.meiiie_state_create(modelPtr, activeKvLen);
    st1 = wasm.meiiie_state_create(modelPtr, activeKvLen);
    lgPtr0 = wasm.meiiie_alloc(vocabSize * 4);
    lgPtr1 = wasm.meiiie_alloc(vocabSize * 4);
    if (!st0 || !st1 || !lgPtr0 || !lgPtr1) {
      freeWasmAllocations();
      throw new Error("Không đủ RAM WASM để cấp phát KV-cache 2 nhánh.");
    }

    self.postMessage({
      type: "ready",
      vocabSize,
      maxSeqLen: activeKvLen,
      sizeMb: (totalBytes / (1024 * 1024)).toFixed(1),
      fromCache: cachedPartsHit === totalParts,
      initMs: Math.round(performance.now() - tParse),
    });
  } catch (err) {
    freeWasmAllocations();
    if (err && err.name === "AbortError") {
      self.postMessage({ type: "paused" });
      await probeStatus();
    } else {
      self.postMessage({ type: "error", message: String(err && err.message ? err.message : err) });
      await probeStatus();
    }
  } finally {
    initInFlight = false;
    downloadAbort = null;
  }
}

function sanitizeBridgeQuote(text) {
  return String(text || "").replace(/["“”]/g, "'").replace(/\n/g, " ").trim();
}

function formatChatPrompt(messages) {
  const parts = ["<|hoithoai|>"];
  for (const m of messages.slice(-8)) {
    const content = String(m.content || "").trim();
    if (!content) continue;
    if (m.role === "user") parts.push(`<|user|>${content}<|end|>`);
    else if (m.role === "assistant") parts.push(`<|assistant|>${content}<|end|>`);
  }
  parts.push("<|assistant|>");
  return parts.join("");
}

function formatTanvanPrompt(messages) {
  const clean = messages
    .slice(-8)
    .map((m) => [m.role, sanitizeBridgeQuote(m.content)])
    .filter((x) => (x[0] === "user" || x[0] === "assistant") && x[1]);
  if (!clean.length) return '<|tanvan|>Mình nghĩ một lát rồi trả lời: "';
  if (clean.length === 1 && clean[0][0] === "user") {
    return `<|tanvan|>Nghe người đối diện bảo: "${clean[0][1]}"\nMình nghĩ một lát rồi trả lời: "`;
  }
  const lines = ["<|tanvan|>"];
  let firstUser = true;
  for (const [role, text] of clean) {
    if (role === "user") {
      lines.push(`${firstUser ? "Người đối diện bảo" : "Người đối diện nói tiếp"}: "${text}"\n`);
      firstUser = false;
    } else {
      lines.push(`Mình đáp: "${text}"\n`);
    }
  }
  lines.push('Mình nghĩ một lát rồi trả lời: "');
  return lines.join("");
}

function innerQuoteDepth(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\u201c") depth++;
    else if (ch === "\u201d") { if (depth > 0) depth--; }
    else if (ch === '"') {
      const isOpen = i === 0 || " \t\r\n([{\u2014\u2013-:/,;".includes(text[i - 1]);
      if (isOpen) depth++;
      else if (depth > 0) depth--;
    }
  }
  return depth;
}

function splitPoeStop(text, minChars = 12) {
  let turnPos = -1;
  const mt = TURN_LEAK_RE.exec(text);
  if (mt && text.slice(0, mt.index).trimEnd().length >= minChars) turnPos = mt.index;

  let quotePos = -1;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\u201c") depth++;
    else if (ch === "\u201d") {
      if (depth > 0) depth--;
      else {
        const part = text.slice(0, i).trimEnd();
        if (part.length >= minChars && ![":", ",", ";", "-"].includes(part.slice(-1))) {
          quotePos = i;
          break;
        }
      }
    } else if (ch === '"') {
      const isOpen = i === 0 || " \t\r\n([{\u2014\u2013-:/,;".includes(text[i - 1]);
      if (isOpen) depth++;
      else if (depth > 0) depth--;
      else {
        const part = text.slice(0, i).trimEnd();
        if (part.length >= minChars && ![":", ",", ";", "-"].includes(part.slice(-1))) {
          quotePos = i;
          break;
        }
      }
    }
  }
  let stopPos = -1;
  if (turnPos !== -1 && quotePos !== -1) stopPos = Math.min(turnPos, quotePos);
  else if (turnPos !== -1) stopPos = turnPos;
  else if (quotePos !== -1) stopPos = quotePos;
  if (stopPos !== -1) return [true, text.slice(0, stopPos).trimEnd()];
  return [false, text];
}

function stripDanglingQuote(text) {
  const clean = text.trimEnd();
  if (!clean) return clean;
  if (clean.endsWith('"') && (clean.split('"').length - 1) % 2 === 1) return clean.slice(0, -1).trimEnd();
  if (clean.endsWith("\u201d") && clean.split("\u201c").length < clean.split("\u201d").length) return clean.slice(0, -1).trimEnd();
  return clean;
}

function trimIncompleteTail(text, minKeep = 20) {
  const clean = text.trimEnd();
  if (!clean || ".!?…\u201d\"".includes(clean.slice(-1))) return clean;
  const last = Math.max(clean.lastIndexOf("."), clean.lastIndexOf("!"), clean.lastIndexOf("?"), clean.lastIndexOf("…"));
  return last >= minKeep ? clean.slice(0, last + 1).trimEnd() : clean;
}

function applyRawRepPenalty(arr, generatedIds, penalty) {
  if (penalty <= 1.0 || !generatedIds.length) return;
  const seen = new Set(generatedIds.slice(-180));
  for (const tid of seen) {
    const v = arr[tid];
    arr[tid] = v > 0 ? v / penalty : v * penalty;
  }
}

function collectNgramBanned(gen, ngram = 7) {
  const banned = new Set();
  const n = gen.length;
  if (n < ngram) return banned;
  const prefLen = ngram - 1;
  const lim = n - ngram + 1;
  for (let i = 0; i < lim; i++) {
    let ok = true;
    for (let j = 0; j < prefLen; j++) {
      if (gen[i + j] !== gen[n - prefLen + j]) { ok = false; break; }
    }
    if (ok) banned.add(gen[i + prefLen]);
  }
  return banned;
}

function detectLongLoop(gen) {
  const n = gen.length;
  const maxSpan = Math.min(48, Math.floor(n / 2));
  for (let span = maxSpan; span >= 10; span--) {
    let same = true;
    for (let j = 0; j < span; j++) {
      if (gen[n - 2 * span + j] !== gen[n - span + j]) { same = false; break; }
    }
    if (same) return span;
  }
  return 0;
}

function logSoftmaxInPlace(arr) {
  let maxV = -Infinity;
  for (let i = 0; i < arr.length; i++) if (arr[i] > maxV) maxV = arr[i];
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += Math.exp(arr[i] - maxV);
  const lse = maxV + Math.log(sum);
  for (let i = 0; i < arr.length; i++) arr[i] -= lse;
}

function sampleTopP(scores, banned, generatedIds, prevAssistantIds, temperature, topP, minP) {
  for (const tid of banned) {
    if (tid >= 0 && tid < scores.length) scores[tid] = -Infinity;
  }
  const pos = generatedIds.length;
  if (nonWordIds.size && pos >= 2 && generatedIds[pos - 1] === generatedIds[pos - 2]) {
    const lastTid = generatedIds[pos - 1];
    if (nonWordIds.has(lastTid) && lastTid >= 0 && lastTid < scores.length) {
      scores[lastTid] = -Infinity;
    }
  }
  if (prevAssistantIds && prevAssistantIds.length) {
    if (pos === 0 && prevAssistantIds.length >= 4) {
      const tid = prevAssistantIds[0];
      if (tid >= 0 && tid < scores.length) {
        scores[tid] = scores[tid] > 0 ? scores[tid] / 1.35 : scores[tid] * 1.35;
      }
    } else if (pos >= 1 && pos < prevAssistantIds.length) {
      let matchPref = true;
      for (let i = 0; i < pos; i++) {
        if (generatedIds[i] !== prevAssistantIds[i]) { matchPref = false; break; }
      }
      if (matchPref) {
        const tid = prevAssistantIds[pos];
        if (tid >= 0 && tid < scores.length) {
          scores[tid] = scores[tid] > 0 ? scores[tid] / 2.5 : scores[tid] * 2.5;
        }
      }
    }
    if (pos >= 3 && prevAssistantIds.length >= 4) {
      const t0 = generatedIds[pos - 3], t1 = generatedIds[pos - 2], t2 = generatedIds[pos - 1];
      const lim = prevAssistantIds.length - 3;
      for (let j = 0; j < lim; j++) {
        if (prevAssistantIds[j] === t0 && prevAssistantIds[j + 1] === t1 && prevAssistantIds[j + 2] === t2) {
          const nxt = prevAssistantIds[j + 3];
          if (nxt >= 0 && nxt < scores.length) scores[nxt] -= 5.5;
        }
      }
    }
  }
  if (temperature <= 0) {
    let bestI = 0, bestV = -Infinity;
    for (let i = 0; i < scores.length; i++) {
      if (scores[i] > bestV) { bestV = scores[i]; bestI = i; }
    }
    return bestI;
  }
  const K = 160;
  const topIdx = new Int32Array(K);
  const topVal = new Float32Array(K);
  topVal.fill(-Infinity);
  const invT = 1.0 / temperature;
  for (let i = 0; i < scores.length; i++) {
    const v = scores[i] * invT;
    if (v > topVal[K - 1]) {
      let p = K - 1;
      while (p > 0 && v > topVal[p - 1]) {
        topVal[p] = topVal[p - 1];
        topIdx[p] = topIdx[p - 1];
        p--;
      }
      topVal[p] = v;
      topIdx[p] = i;
    }
  }
  const maxV = topVal[0];
  const probs = new Float32Array(K);
  let sum = 0;
  for (let i = 0; i < K; i++) {
    if (!Number.isFinite(topVal[i])) { probs[i] = 0; continue; }
    probs[i] = Math.exp(topVal[i] - maxV);
    sum += probs[i];
  }
  if (sum <= 0) return topIdx[0];
  for (let i = 0; i < K; i++) probs[i] /= sum;
  const thresh = probs[0] * minP;
  let keptSum = 0;
  let cum = 0;
  for (let i = 0; i < K; i++) {
    const p = probs[i];
    cum += p;
    if (i > 0 && (p < thresh || (cum - p) > topP)) {
      probs[i] = 0;
    } else {
      keptSum += p;
    }
  }
  if (keptSum <= 0) return topIdx[0];
  let r = Math.random() * keptSum;
  for (let i = 0; i < K; i++) {
    r -= probs[i];
    if (r <= 0) return topIdx[i];
  }
  return topIdx[0];
}

async function generateReply({ messages, mode, requestId }) {
  if (!modelPtr || genInFlight) return;
  genInFlight = true;
  genAbort = false;
  try {
    const isPoe = mode !== "base";
    const t0 = performance.now();
    const promptCap = Math.max(64, activeKvLen - 128);
    let cIds = tok.encode(formatChatPrompt(messages));
    if (cIds.length > promptCap) cIds = cIds.slice(-promptCap);
    let sIds = isPoe ? tok.encode(formatTanvanPrompt(messages)) : [];
    if (sIds.length > promptCap) sIds = sIds.slice(-promptCap);
    const maxPrompt = Math.max(cIds.length, sIds.length);
    const limit = Math.max(16, activeKvLen - maxPrompt - 1);

    wasm.meiiie_state_reset(st0);
    if (isPoe) wasm.meiiie_state_reset(st1);

    if (isPoe) {
      const n0 = sIds.length - 1;
      const n1 = cIds.length - 1;
      const common = Math.min(n0, n1);
      for (let i = 0; i < common; i++) {
        if (genAbort) break;
        wasm.meiiie_forward_token_pair(modelPtr, st0, sIds[i], st1, cIds[i], 0, 0, 0);
      }
      for (let i = common; i < n0 && !genAbort; i++) wasm.meiiie_forward_token(modelPtr, st0, sIds[i], 0, 0);
      for (let i = common; i < n1 && !genAbort; i++) wasm.meiiie_forward_token(modelPtr, st1, cIds[i], 0, 0);
      if (!genAbort) {
        wasm.meiiie_forward_token_pair(modelPtr, st0, sIds[n0], st1, cIds[n1], lgPtr0, lgPtr1, 1);
      }
    } else {
      for (let i = 0; i < cIds.length - 1 && !genAbort; i++) {
        wasm.meiiie_forward_token(modelPtr, st0, cIds[i], 0, 0);
      }
      if (!genAbort) {
        wasm.meiiie_forward_token(modelPtr, st0, cIds[cIds.length - 1], lgPtr0, 1);
      }
    }

    const tPrefill = performance.now() - t0;
    const tGenStart = performance.now();
    const prevAssistantIds = [];
    for (let i = messages.length - 1; i >= Math.max(0, messages.length - 8); i--) {
      const m = messages[i];
      if (m && m.role === "assistant" && String(m.content || "").trim()) {
        const idsM = tok.encode(String(m.content).trim());
        if (idsM.length) {
          if (prevAssistantIds.length) prevAssistantIds.push(-1);
          for (const tid of idsM) prevAssistantIds.push(tid);
        }
      }
    }
    const gen = [];
    let decodedSoFar = "";
    let emitted = "";
    let stopReason = genAbort ? "cancelled" : "length";
    let overrideFinal = null;
    const lsBuf = new Float32Array(vocabSize);
    const lcBuf = new Float32Array(vocabSize);
    const fused = new Float32Array(vocabSize);
    const taperSteps = 14;
    const taperPen = 2.6;

    for (let step = 0; step < limit && !genAbort; step++) {
      if (step > 0) {
        const lastId = gen[gen.length - 1];
        if (isPoe) wasm.meiiie_forward_token_pair(modelPtr, st0, lastId, st1, lastId, lgPtr0, lgPtr1, 1);
        else wasm.meiiie_forward_token(modelPtr, st0, lastId, lgPtr0, 1);
      }

      const banned = collectNgramBanned(gen, 7);
      if (selfNameStarterIds.length) {
        if (step === 0) {
          for (const bid of selfNameStarterIds) banned.add(bid);
        } else if (step < 18 && gen.length && SELF_GREETING_VOCATIVE_RE.test(decodedSoFar)) {
          for (const bid of selfNameStarterIds) banned.add(bid);
        }
      }
      let nextId = 0;
      if (isPoe) {
        lsBuf.set(new Float32Array(mem.buffer, lgPtr0, vocabSize));
        lcBuf.set(new Float32Array(mem.buffer, lgPtr1, vocabSize));
        applyRawRepPenalty(lsBuf, gen, 1.15);
        applyRawRepPenalty(lcBuf, gen, 1.15);
        if (step < taperSteps) {
          const sc = taperPen * (1.0 - step / taperSteps);
          for (const qid of quoteStopIds) lsBuf[qid] -= sc;
          for (const sid of tok.stopIds) lcBuf[sid] -= sc * 0.6;
        }
        logSoftmaxInPlace(lsBuf);
        logSoftmaxInPlace(lcBuf);
        for (let i = 0; i < vocabSize; i++) fused[i] = 0.45 * lsBuf[i] + 0.55 * lcBuf[i];
        const decTrim = decodedSoFar.trimEnd();
        if (step >= taperSteps && decTrim && ".!?…\u201d\"".includes(decTrim.slice(-1)) && innerQuoteDepth(decTrim) === 0) {
          let pStop = 0;
          let bestSid = tok.stopIds[0];
          let bestLp = -Infinity;
          for (const sid of tok.stopIds) {
            pStop += Math.exp(lcBuf[sid]);
            if (lcBuf[sid] > bestLp) { bestLp = lcBuf[sid]; bestSid = sid; }
          }
          if (pStop >= 0.45 && bestLp > fused[bestSid]) fused[bestSid] = bestLp;
        }
        nextId = sampleTopP(fused, banned, gen, prevAssistantIds, 0.62, 0.92, 0.06);
      } else {
        lcBuf.set(new Float32Array(mem.buffer, lgPtr0, vocabSize));
        applyRawRepPenalty(lcBuf, gen, 1.13);
        nextId = sampleTopP(lcBuf, banned, gen, prevAssistantIds, 0.65, 0.94, 0.06);
      }

      if (tok.stopIds.includes(nextId)) { stopReason = "stop"; break; }
      gen.push(nextId);
      const loopSpan = detectLongLoop(gen);
      if (loopSpan > 0) {
        stopReason = "stop";
        const dedup = tok.decode(gen.slice(0, gen.length - loopSpan)).replace(/\ufffd+$/, "");
        overrideFinal = trimIncompleteTail(isPoe ? stripDanglingQuote(splitPoeStop(dedup, 12)[1]) : dedup);
        break;
      }

      const decoded = tok.decode(gen).replace(/\ufffd+$/, "");
      decodedSoFar = decoded;
      if (PUNCT_SPAM_TAIL_RE.test(decoded)) {
        stopReason = "stop";
        const cleaned = decoded.replace(PUNCT_SPAM_TAIL_RE, "").trimEnd();
        overrideFinal = trimIncompleteTail(isPoe ? stripDanglingQuote(splitPoeStop(cleaned, 12)[1]) : cleaned);
        break;
      }
      let clean = decoded;
      if (isPoe) {
        const [hit, part] = splitPoeStop(decoded, 12);
        clean = part;
        if (hit) {
          stopReason = "stop";
          if (clean.length > emitted.length) {
            self.postMessage({ type: "delta", requestId, text: clean.slice(emitted.length) });
            emitted = clean;
          }
          break;
        }
      }
      if (clean.length > emitted.length) {
        self.postMessage({ type: "delta", requestId, text: clean.slice(emitted.length) });
        emitted = clean;
      }
      await new Promise((r) => setTimeout(r, 0));
    }

    if (genAbort) stopReason = "cancelled";
    let finalText = overrideFinal !== null ? overrideFinal : tok.decode(gen).replace(/\ufffd+$/, "");
    if (overrideFinal === null) {
      if (isPoe) finalText = stripDanglingQuote(splitPoeStop(finalText, 12)[1]);
      if (stopReason === "length") finalText = trimIncompleteTail(finalText);
    }
    const genSec = Math.max((performance.now() - tGenStart) / 1000, 1e-4);
    self.postMessage({
      type: "done",
      requestId,
      content: finalText.trim(),
      tokens: gen.length,
      prefillMs: Math.round(tPrefill),
      tps: Number((gen.length / genSec).toFixed(2)),
      stopReason,
    });
  } catch (err) {
    self.postMessage({ type: "error", requestId, message: String(err && err.message ? err.message : err) });
  } finally {
    genInFlight = false;
  }
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  try {
    if (msg.type === "probe") await probeStatus();
    else if (msg.type === "init") await initEngine(msg);
    else if (msg.type === "pause_download") {
      if (downloadAbort) downloadAbort.abort();
    } else if (msg.type === "generate") await generateReply(msg);
    else if (msg.type === "stop") genAbort = true;
    else if (msg.type === "clear_cache") {
      if (downloadAbort) downloadAbort.abort();
      genAbort = true;
      freeWasmAllocations();
      try { await caches.delete(CACHE_NAME); } catch (_) {}
      self.postMessage({ type: "cache_cleared" });
      await probeStatus();
    }
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.message ? err.message : err) });
  }
};
