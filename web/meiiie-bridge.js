(function () {
  "use strict";

  const STORE_KEY = "meiiie.aurora.wasm.v1";
  const REAL_FETCH = window.fetch.bind(window);
  const REAL_ES = window.EventSource;
  const params = new URLSearchParams(location.search);
  const WEIGHTS_URL = params.get("weights") || "/meiiie_1b_v4_q4.mbin";
  const TOKENIZER_URL = params.get("tokenizer") || "/tokenizer.json";
  const WASM_URL = "/meiiie.wasm?v=wasm2";

  try {
    if (!localStorage.getItem("neko-aurora-lang")) {
      localStorage.setItem("neko-aurora-lang", "vi");
    }
  } catch (_) {}

  if (location.hash === "#meiiie-1b-v4-poe") {
    try { history.replaceState(null, "", "#meiiie-tanvan"); } catch (_) {}
  }

  function uid(prefix) {
    const rnd = (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
    return `${prefix}_${rnd}`;
  }

  function nowIso() {
    return new Date().toISOString();
  }

  const WASM_MODELS = [
    {
      id: "meiiie-1b-v4-poe",
      name: "Meiiie 1B · Hồn Tản Văn (PoE)",
      short_name: "Meiiie 1B · Hồn Văn (PoE)",
      params_label: "1.06B · Q4 WASM",
      available: true,
    },
    {
      id: "meiiie-1b-v4-base",
      name: "Meiiie 1B · Bản Gốc 25B (1x)",
      short_name: "Meiiie 1B · Bản Gốc (1x)",
      params_label: "1.06B · Q4 WASM",
      available: true,
    },
  ];
  const defaultModelId = "meiiie-1b-v4-poe";

  function encodeSelection(modelId, mode) {
    return `${modelId}::${mode || "chat"}`;
  }

  function decodeSelection(sel) {
    if (!sel || typeof sel !== "string") return { modelId: defaultModelId, mode: "chat" };
    const parts = sel.split("::");
    const mid = WASM_MODELS.some((m) => m.id === parts[0]) ? parts[0] : defaultModelId;
    return { modelId: mid, mode: parts[1] || "chat" };
  }

  function buildModelMenu() {
    return WASM_MODELS.map((m) => ({
      id: encodeSelection(m.id, "chat"),
      label: m.short_name,
      provider: "Meiiie WASM",
      modelId: m.id,
      mode: "chat",
    }));
  }

  function aiInfoFor(selection) {
    const { modelId } = decodeSelection(selection);
    const spec = WASM_MODELS.find((m) => m.id === modelId) || WASM_MODELS[0];
    const unifiedSel = encodeSelection(spec.id, "chat");
    return {
      configured: true,
      provider: "Meiiie",
      model: unifiedSel,
      modelLabel: spec.short_name,
      runtime: "Meiiie 1B · WebAssembly SIMD128",
      selection: unifiedSel,
    };
  }

  function defaultBots() {
    const t = nowIso();
    return [
      {
        id: "meiiie-tanvan",
        name: "Meiiie · Hồn Tản Văn (PoE)",
        desc: "Hợp nhất Tích Chuyên gia 0.45 logP(<|tanvan|>) + 0.55 logP(BaseChat) trên trọng số gốc 25B sạch, chạy 100% trên trình duyệt.",
        av: { shape: 7, color: 9 },
        pin: true,
        status: "idle",
        t,
        snip: "Trò chuyện thấm chất văn chương, tự nhiên, chạy cục bộ bằng WASM.",
        modelSel: encodeSelection("meiiie-1b-v4-poe", "chat"),
        starters: [
          "Hôm nay trời mưa buồn quá, nói gì đó cho mình đỡ nặng lòng đi.",
          "Viết một đoạn tả cảnh mùa đông thật sâu lắng xem.",
          "Bạn biết bài thơ nào hay về mùa thu không? Đọc cho mình nghe vài câu nhé.",
        ],
      },
      {
        id: "meiiie-1b-v4-base",
        name: "Meiiie 1B · Bản Gốc 25B",
        desc: "Bản gốc 25B dùng chung trọng số WASM RAM với PoE (đổi 0 giây), chạy nhanh gấp ~1.7x và bám sự thật tốt hơn.",
        av: { shape: 5, color: 4 },
        pin: true,
        status: "idle",
        t,
        snip: "Chạy đơn nhánh 1x nhanh hơn, giữ giọng đời thường.",
        modelSel: encodeSelection("meiiie-1b-v4-base", "chat"),
        starters: [
          "Ê Meiiie, tối nay trời mát ghê ha.",
          "Theo bạn, hạnh phúc thật sự là gì?",
          "Gợi ý vài việc nhẹ nhàng để kết thúc một ngày mệt mỏi.",
        ],
      },
    ];
  }

  function loadStore() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.workspaceId && Array.isArray(parsed.agents) && parsed.agents.length) {
          parsed.agents.forEach((a) => {
            a.status = "idle";
            delete a.activeModel;
            const { modelId } = decodeSelection(a.modelSel);
            a.modelSel = encodeSelection(modelId, "chat");
          });
          return parsed;
        }
      }
    } catch (_) {}
    const fresh = {
      workspaceId: uid("meiiie_wasm"),
      defaultSelection: encodeSelection(defaultModelId, "chat"),
      agents: defaultBots(),
      messages: {},
      memory: {},
      createdAt: nowIso(),
    };
    saveStore(fresh);
    return fresh;
  }

  function saveStore(db) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(db));
    } catch (_) {}
  }

  let DB = loadStore();

  function hydrateAgent(a) {
    const sel = a.modelSel || DB.defaultSelection || encodeSelection(defaultModelId, "chat");
    return { ...a, ai: aiInfoFor(sel) };
  }

  const listeners = new Set();
  function emitSSE(type, payload) {
    const data = JSON.stringify(payload);
    const ev = { type, data };
    listeners.forEach((es) => {
      try { es._dispatch(type, ev); } catch (_) {}
    });
  }

  class LocalEventSource {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this._handlers = new Map();
      this.onopen = null;
      this.onerror = null;
      this.onmessage = null;
      listeners.add(this);
      setTimeout(() => {
        if (this.readyState === 1 && typeof this.onopen === "function") {
          this.onopen({ type: "open" });
        }
      }, 20);
    }
    addEventListener(type, fn) {
      if (!this._handlers.has(type)) this._handlers.set(type, new Set());
      this._handlers.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._handlers.get(type)?.delete(fn);
    }
    _dispatch(type, ev) {
      if (this.readyState !== 1) return;
      const set = this._handlers.get(type);
      if (set) set.forEach((fn) => fn(ev));
      if (type === "message" && typeof this.onmessage === "function") this.onmessage(ev);
    }
    close() {
      this.readyState = 2;
      listeners.delete(this);
    }
  }

  window.EventSource = function (url, opts) {
    if (typeof url === "string" && url.startsWith("/app/api/events")) {
      return new LocalEventSource(url);
    }
    return new REAL_ES(url, opts);
  };

  function detectDeviceGuard() {
    const ua = navigator.userAgent || "";
    const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const memGb = Number(navigator.deviceMemory || 0);
    if (isIOS) {
      return {
        warn: true,
        isIOS: true,
        text: "Bản WASM mới đã tối ưu RAM xuống ~710 MB (KV 512) và tải vào cache trước khi nạp RAM. Trên iPhone đời mới (6-8 GB RAM) có thể thử chạy trực tiếp; nếu Safari tự tải lại tab do giới hạn bộ nhớ, hãy dùng máy tính hoặc Android RAM >= 8 GB.",
      };
    }
    if (memGb > 0 && memGb <= 4) {
      return {
        warn: true,
        isIOS: false,
        text: `Thiết bị báo ~${memGb} GB RAM. Hãy đóng bớt các tab khác trước khi nạp ~710 MB vào bộ nhớ WASM.`,
      };
    }
    return { warn: false, isIOS: false, text: "" };
  }

  const deviceGuard = detectDeviceGuard();
  let wasmWorker = null;
  let engineState = "probing";
  let lastError = "";
  let probeInfo = {
    simdSupported: true,
    cacheApiAvailable: true,
    totalBytes: 665637024,
    totalParts: 40,
    cachedParts: 0,
    cachedBytes: 0,
    fullyCached: false,
    quotaBytes: 0,
    usageBytes: 0,
  };
  let progressInfo = { loaded: 0, total: 665637024, part: 0, totalParts: 40, speedMb: 0, etaSec: null, fromCacheNow: false };
  let activeRun = null;
  let pendingReplyJob = null;
  let reqCounter = 0;

  function ensureWorker() {
    if (wasmWorker) return wasmWorker;
    wasmWorker = new Worker("/app/worker.js?v=wasm2", { type: "module" });
    wasmWorker.onmessage = (ev) => handleWorkerMessage(ev.data || {});
    wasmWorker.onerror = (err) => {
      lastError = `Lỗi Worker WASM: ${err.message || "không xác định"}`;
      engineState = "idle";
      finalizeRunWithError(lastError);
      syncLifecycleUi();
    };
    wasmWorker.postMessage({ type: "probe" });
    return wasmWorker;
  }

  function startWasmDownloadOrHydrate() {
    ensureWorker();
    if (engineState === "downloading" || engineState === "hydrating" || engineState === "ready") return;
    lastError = "";
    engineState = "downloading";
    syncLifecycleUi();
    const isDesktop = !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "") && !deviceGuard.isIOS;
    wasmWorker.postMessage({
      type: "init",
      wasmUrl: WASM_URL,
      tokenizerUrl: TOKENIZER_URL,
      weightsUrl: WEIGHTS_URL,
      maxKvLen: deviceGuard.isIOS ? 512 : (isDesktop ? 1536 : 768),
    });
  }

  function pauseWasmDownload() {
    if (!wasmWorker) return;
    wasmWorker.postMessage({ type: "pause_download" });
  }

  function purgeWasmCache() {
    if (probeInfo.cachedParts > 0 && !confirm("Xóa toàn bộ 635 MB bộ nhớ đệm trọng số khỏi trình duyệt?")) return;
    ensureWorker();
    lastError = "";
    pendingReplyJob = null;
    if (activeRun) finalizeRunWithError("Đã xóa bộ nhớ đệm trọng số.");
    engineState = "probing";
    wasmWorker.postMessage({ type: "clear_cache" });
    syncLifecycleUi();
  }

  function finalizeRunWithError(errText) {
    if (!activeRun) return;
    const run = activeRun;
    activeRun = null;
    const { agent, taskId } = run;
    const botMsg = {
      id: uid("m"),
      agentId: agent.id,
      role: "system",
      from: agent.id,
      text: errText,
      t: nowIso(),
      taskId,
    };
    const arr = DB.messages[agent.id] || (DB.messages[agent.id] = []);
    arr.push(botMsg);
    agent.status = "idle";
    delete agent.activeModel;
    agent.t = botMsg.t;
    saveStore(DB);
    emitSSE("message", botMsg);
    emitSSE("draft_end", { id: taskId, agentId: agent.id });
    emitSSE("agent", hydrateAgent(agent));
  }

  function handleWorkerMessage(msg) {
    if (msg.type === "probe_result") {
      probeInfo = msg;
      if (engineState === "probing" || engineState === "idle") {
        engineState = msg.ready ? "ready" : "idle";
      }
      syncLifecycleUi();
    } else if (msg.type === "status") {
      if (msg.stage === "parse") engineState = "hydrating";
      syncLifecycleUi(msg.message);
    } else if (msg.type === "progress") {
      engineState = "downloading";
      progressInfo = msg;
      syncLifecycleUi();
    } else if (msg.type === "ready") {
      engineState = "ready";
      lastError = "";
      probeInfo.fullyCached = true;
      probeInfo.cachedParts = probeInfo.totalParts;
      probeInfo.cachedBytes = probeInfo.totalBytes;
      closeLifecycleModal();
      syncLifecycleUi();
      if (pendingReplyJob) {
        const job = pendingReplyJob;
        pendingReplyJob = null;
        dispatchWorkerReply(job.agent, job.userMsg);
      }
    } else if (msg.type === "paused") {
      engineState = "idle";
      if (pendingReplyJob) {
        const job = pendingReplyJob;
        pendingReplyJob = null;
        job.agent.status = "idle";
        delete job.agent.activeModel;
        emitSSE("agent", hydrateAgent(job.agent));
      }
      syncLifecycleUi();
    } else if (msg.type === "cache_cleared") {
      engineState = "idle";
      syncLifecycleUi();
    } else if (msg.type === "delta") {
      if (!activeRun || msg.requestId !== activeRun.requestId) return;
      if (msg.text) {
        const isFirst = !activeRun.accumulated;
        activeRun.accumulated += msg.text;
        emitSSE(
          "delta",
          isFirst
            ? { id: activeRun.taskId, agentId: activeRun.agent.id, from: activeRun.agent.id, text: activeRun.accumulated }
            : { id: activeRun.taskId, agentId: activeRun.agent.id, from: activeRun.agent.id, delta: msg.text }
        );
      }
    } else if (msg.type === "done") {
      if (!activeRun || msg.requestId !== activeRun.requestId) return;
      const run = activeRun;
      activeRun = null;
      engineState = "ready";
      const { agent, taskId } = run;
      const rawOut = (msg.content || run.accumulated || "(Meiiie chưa có câu trả lời cho lượt này.)").trim();
      const footer = msg.tokens > 0 && msg.tps > 0
        ? `\n\n_${msg.tokens} tok · ${msg.tps} tok/s · WASM trên máy bạn_`
        : "";
      const textOut = rawOut + footer;
      const botMsg = {
        id: uid("m"),
        agentId: agent.id,
        role: "agent",
        from: agent.id,
        text: textOut,
        rawText: rawOut,
        t: nowIso(),
        taskId,
        interrupted: msg.stopReason === "cancelled" || undefined,
      };
      const arr = DB.messages[agent.id] || (DB.messages[agent.id] = []);
      arr.push(botMsg);
      if (arr.length > 100) DB.messages[agent.id] = arr.slice(-100);
      agent.status = "idle";
      delete agent.activeModel;
      agent.t = botMsg.t;
      agent.snip = rawOut.replace(/\s+/g, " ").slice(0, 90);
      saveStore(DB);
      emitSSE("message", botMsg);
      emitSSE("draft_end", { id: taskId, agentId: agent.id });
      emitSSE("agent", hydrateAgent(agent));
      syncLifecycleUi();
    } else if (msg.type === "error") {
      lastError = msg.message || "Đã xảy ra lỗi WASM.";
      if (activeRun && (!msg.requestId || msg.requestId === activeRun.requestId)) {
        engineState = "ready";
        finalizeRunWithError(`Lỗi sinh phản hồi: ${lastError}`);
      } else {
        engineState = "idle";
        if (pendingReplyJob) {
          const job = pendingReplyJob;
          pendingReplyJob = null;
          job.agent.status = "idle";
          delete job.agent.activeModel;
          emitSSE("agent", hydrateAgent(job.agent));
        }
      }
      syncLifecycleUi();
    }
  }

  function dispatchWorkerReply(agent, userMsg) {
    if (activeRun) {
      ensureWorker().postMessage({ type: "stop" });
    }
    const { modelId } = decodeSelection(agent.modelSel || DB.defaultSelection);
    const spec = WASM_MODELS.find((m) => m.id === modelId) || WASM_MODELS[0];
    const mode = modelId === "meiiie-1b-v4-base" ? "base" : "poe";
    const taskId = userMsg.taskId || uid("t");
    const requestId = ++reqCounter;

    activeRun = { agent, taskId, requestId, accumulated: "", stopped: false };
    engineState = "generating";
    agent.status = "working";
    agent.activeModel = spec.short_name;
    saveStore(DB);
    emitSSE("agent", hydrateAgent(agent));
    syncLifecycleUi();

    const history = (DB.messages[agent.id] || [])
      .filter((m) => m.role === "user" || m.role === "agent")
      .slice(-10)
      .map((m) => ({
        role: m.role === "user" ? "user" : "assistant",
        content: (m.rawText != null ? m.rawText : String(m.text || "").replace(/\n\n_[^\n]*WASM[^\n]*_\s*$/i, "")).trim(),
      }))
      .filter((m) => m.content);

    ensureWorker().postMessage({ type: "generate", requestId, mode, messages: history });
  }

  function runMeiiieReply(agent, userMsg) {
    ensureWorker();
    if (engineState === "ready") {
      dispatchWorkerReply(agent, userMsg);
      return;
    }
    pendingReplyJob = { agent, userMsg };
    agent.status = "working";
    agent.activeModel = probeInfo.fullyCached ? "Đang nạp từ cache (< 1s)..." : "Chờ tải Meiiie 1B (635 MB)...";
    emitSSE("agent", hydrateAgent(agent));
    if (probeInfo.fullyCached) {
      startWasmDownloadOrHydrate();
    } else {
      openLifecycleModal();
      syncLifecycleUi();
    }
  }

  let modalEl = null;
  let bannerEl = null;

  function ensureLifecycleElements() {
    if (!document.body) return;
    if (!modalEl) {
      const wrap = document.createElement("div");
      wrap.id = "meiiieWasmModal";
      wrap.className = "meiiie-consent-backdrop hidden";
      wrap.setAttribute("role", "dialog");
      wrap.setAttribute("aria-modal", "true");
      wrap.innerHTML = `
        <div class="meiiie-consent-card meiiie-wasm-card">
          <div class="meiiie-consent-badge"><span class="meiiie-consent-badge-dot" id="mwDot"></span>Meiiie 1B v4 · WebAssembly SIMD128 (0 Máy Chủ)</div>
          <h2 class="meiiie-consent-title" id="mwTitle">Chạy Meiiie 1B v4 trực tiếp trên máy bạn</h2>
          <p class="meiiie-consent-lead" id="mwLead">Toàn bộ suy luận chạy cục bộ bằng CPU trình duyệt của bạn, không gửi dữ liệu ra ngoài. Chỉ cần tải 1 lần 634.8 MB (chia 40 mảnh 16 MB hỗ trợ tải tiếp nếu rớt mạng) và lưu vào bộ nhớ đệm.</p>
          <div class="meiiie-wasm-notice hidden" id="mwNotice"></div>
          <div class="meiiie-wasm-progress hidden" id="mwProgWrap">
            <div class="meiiie-wasm-track"><div class="meiiie-wasm-fill" id="mwProgFill"></div></div>
            <div class="meiiie-wasm-meta"><span id="mwProgLeft">0 / 634.8 MB</span><span id="mwProgRight">0/40 phần</span></div>
          </div>
          <ul class="meiiie-consent-points meiiie-wasm-stats">
            <li><strong>Bộ nhớ đệm:</strong> <span id="mwStatCache">Đang kiểm tra...</span></li>
            <li><strong>Trình duyệt:</strong> <span id="mwStatSimd">Đang kiểm tra SIMD128...</span></li>
            <li><strong>Hạn mức lưu trữ:</strong> <span id="mwStatQuota">...</span></li>
          </ul>
          <div class="meiiie-consent-actions meiiie-wasm-actions">
            <button type="button" class="meiiie-consent-accept" id="mwStartBtn">Tải &amp; Khởi chạy (635 MB)</button>
            <button type="button" class="meiiie-wasm-sec hidden" id="mwPauseBtn">Tạm dừng</button>
            <button type="button" class="meiiie-wasm-danger hidden" id="mwPurgeBtn">Xóa 635 MB cache</button>
            <button type="button" class="meiiie-wasm-sec" id="mwCloseBtn">Đóng</button>
          </div>
        </div>
      `;
      document.body.appendChild(wrap);
      modalEl = wrap;
      wrap.addEventListener("click", (e) => {
        if (e.target === wrap && engineState !== "downloading" && engineState !== "hydrating") {
          closeLifecycleModal();
        }
      });
      wrap.querySelector("#mwStartBtn").addEventListener("click", () => startWasmDownloadOrHydrate());
      wrap.querySelector("#mwPauseBtn").addEventListener("click", () => pauseWasmDownload());
      wrap.querySelector("#mwPurgeBtn").addEventListener("click", () => purgeWasmCache());
      wrap.querySelector("#mwCloseBtn").addEventListener("click", () => closeLifecycleModal());
    }

    const listScroll = document.getElementById("listScroll");
    const featured = document.getElementById("featured");
    if (listScroll && featured && !bannerEl) {
      const box = document.createElement("section");
      box.id = "meiiieWasmBanner";
      box.className = "meiiie-wasm-banner";
      box.innerHTML = `
        <div class="meiiie-wasm-banner-top">
          <div>
            <div class="meiiie-wasm-banner-title" id="mwbTitle">Meiiie 1B v4 · Chạy 100% trên trình duyệt</div>
            <div class="meiiie-wasm-banner-sub" id="mwbSub">Đang kiểm tra bộ nhớ đệm trình duyệt...</div>
          </div>
          <div class="meiiie-wasm-banner-btns">
            <button type="button" class="meiiie-wasm-b-primary" id="mwbStartBtn">Tải (635 MB)</button>
            <button type="button" class="meiiie-wasm-b-ghost hidden" id="mwbPauseBtn">Tạm dừng</button>
            <button type="button" class="meiiie-wasm-b-ghost" id="mwbManageBtn">Chi tiết</button>
          </div>
        </div>
        <div class="meiiie-wasm-progress hidden" id="mwbProgWrap">
          <div class="meiiie-wasm-track"><div class="meiiie-wasm-fill" id="mwbProgFill"></div></div>
          <div class="meiiie-wasm-meta"><span id="mwbProgLeft">0 / 634.8 MB</span><span id="mwbProgRight">0/40 phần</span></div>
        </div>
        <div class="meiiie-wasm-notice hidden" id="mwbNotice"></div>
      `;
      listScroll.insertBefore(box, featured);
      bannerEl = box;
      box.querySelector("#mwbStartBtn").addEventListener("click", () => startWasmDownloadOrHydrate());
      box.querySelector("#mwbPauseBtn").addEventListener("click", () => pauseWasmDownload());
      box.querySelector("#mwbManageBtn").addEventListener("click", () => openLifecycleModal());
    }

    const termsBtn = document.getElementById("meiiieTermsBtn");
    if (termsBtn && !termsBtn.dataset.boundWasm) {
      termsBtn.dataset.boundWasm = "1";
      termsBtn.title = "Quản lý tải trọng số Meiiie 1B v4 (WASM)";
      termsBtn.addEventListener("click", () => openLifecycleModal());
    }
  }

  function openLifecycleModal() {
    ensureLifecycleElements();
    if (modalEl) modalEl.classList.remove("hidden");
    syncLifecycleUi();
  }

  function closeLifecycleModal() {
    if (modalEl) modalEl.classList.add("hidden");
  }

  function syncLifecycleUi(customStatus) {
    ensureLifecycleElements();
    const cachedMb = (probeInfo.cachedBytes / (1024 * 1024)).toFixed(0);
    const totalMb = (probeInfo.totalBytes / (1024 * 1024)).toFixed(1);
    const termsBtn = document.getElementById("meiiieTermsBtn");

    if (termsBtn) {
      if (engineState === "ready" || engineState === "generating") {
        termsBtn.textContent = "✓ WASM 1B · Máy bạn";
        termsBtn.dataset.wasmState = "ready";
      } else if (engineState === "downloading" || engineState === "hydrating") {
        const pct = progressInfo.total ? Math.round((progressInfo.loaded / progressInfo.total) * 100) : 0;
        termsBtn.textContent = engineState === "hydrating" ? "Đang nạp RAM..." : `Đang tải ${pct}% (${progressInfo.part}/${progressInfo.totalParts})`;
        termsBtn.dataset.wasmState = "loading";
      } else if (probeInfo.fullyCached) {
        termsBtn.textContent = "⚡ Đã lưu · Bấm nạp";
        termsBtn.dataset.wasmState = "cached";
      } else if (probeInfo.cachedParts > 0) {
        termsBtn.textContent = `Tải tiếp (${probeInfo.cachedParts}/${probeInfo.totalParts})`;
        termsBtn.dataset.wasmState = "partial";
      } else {
        termsBtn.textContent = "Tải 1B WASM (635 MB)";
        termsBtn.dataset.wasmState = "idle";
      }
    }

    if (modalEl) {
      const mTitle = modalEl.querySelector("#mwTitle");
      const mLead = modalEl.querySelector("#mwLead");
      const mNotice = modalEl.querySelector("#mwNotice");
      const mProg = modalEl.querySelector("#mwProgWrap");
      const mFill = modalEl.querySelector("#mwProgFill");
      const mLeft = modalEl.querySelector("#mwProgLeft");
      const mRight = modalEl.querySelector("#mwProgRight");
      const mStart = modalEl.querySelector("#mwStartBtn");
      const mPause = modalEl.querySelector("#mwPauseBtn");
      const mPurge = modalEl.querySelector("#mwPurgeBtn");
      modalEl.querySelector("#mwStatCache").textContent = `${probeInfo.cachedParts}/${probeInfo.totalParts} phần (${cachedMb} / ${totalMb} MB)`;
      modalEl.querySelector("#mwStatSimd").textContent = probeInfo.simdSupported ? "Hỗ trợ WASM SIMD128" : "Không hỗ trợ SIMD128";
      modalEl.querySelector("#mwStatQuota").textContent = probeInfo.quotaBytes
        ? `${(probeInfo.usageBytes / (1024 * 1024)).toFixed(0)} MB / ${(probeInfo.quotaBytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
        : "Không rõ";

      const noticeMsg = lastError || (deviceGuard.warn ? deviceGuard.text : "");
      if (noticeMsg) {
        mNotice.textContent = noticeMsg;
        mNotice.className = `meiiie-wasm-notice ${lastError ? "err" : "warn"}`;
      } else {
        mNotice.className = "meiiie-wasm-notice hidden";
      }

      if (engineState === "ready" || engineState === "generating") {
        mTitle.textContent = "Meiiie 1B v4 đang chạy trên CPU máy bạn";
        mLead.textContent = "Trọng số 634.8 MB đã nạp vào WASM SIMD128. Bạn có thể đổi qua lại giữa Hồn Tản Văn (PoE) và Bản Gốc 25B trong 0 giây.";
        mProg.classList.add("hidden");
        mStart.disabled = true;
        mStart.textContent = "Đã sẵn sàng trong RAM";
        mPause.classList.add("hidden");
        mPurge.classList.remove("hidden");
      } else if (engineState === "downloading" || engineState === "hydrating") {
        const pct = progressInfo.total ? Math.min(100, (progressInfo.loaded / progressInfo.total) * 100) : 0;
        const curMb = (progressInfo.loaded / (1024 * 1024)).toFixed(1);
        mTitle.textContent = customStatus || (engineState === "hydrating" ? "Đang dựng đồ thị & KV-cache..." : "Đang tải trọng số Meiiie 1B v4 Q4...");
        mLead.textContent = "Tải từng mảnh 16 MB trực tiếp vào WASM (không nhân đôi RAM). Tạm dừng bất cứ lúc nào vẫn giữ nguyên phần đã tải.";
        mProg.classList.remove("hidden");
        mFill.style.width = `${pct.toFixed(1)}%`;
        mLeft.textContent = `${curMb} / ${totalMb} MB (${pct.toFixed(0)}%)`;
        mRight.textContent = progressInfo.fromCacheNow
          ? `Cache ${progressInfo.part}/${progressInfo.totalParts}`
          : `${progressInfo.part}/${progressInfo.totalParts} · ${progressInfo.speedMb} MB/s${progressInfo.etaSec ? ` · ~${progressInfo.etaSec}s` : ""}`;
        mStart.disabled = true;
        mStart.textContent = engineState === "hydrating" ? "Đang khởi tạo..." : `Đang tải ${pct.toFixed(0)}%...`;
        mPause.classList.toggle("hidden", engineState !== "downloading");
        mPurge.classList.add("hidden");
      } else {
        mPause.classList.add("hidden");
        mStart.disabled = !probeInfo.simdSupported;
        if (probeInfo.fullyCached) {
          mTitle.textContent = "Đã lưu đủ 40/40 mảnh trên trình duyệt";
          mLead.textContent = "Bấm Khởi chạy ngay để nạp từ bộ nhớ đệm trong dưới 1 giây (0 MB tải mạng).";
          mStart.textContent = "Khởi chạy ngay (< 1s)";
          mProg.classList.add("hidden");
          mPurge.classList.remove("hidden");
        } else if (probeInfo.cachedParts > 0) {
          const pct = Math.round((probeInfo.cachedParts / probeInfo.totalParts) * 100);
          mTitle.textContent = `Đã tải dở ${probeInfo.cachedParts}/${probeInfo.totalParts} phần (${pct}%)`;
          mLead.textContent = "Bấm Tải tiếp để nối tiếp các mảnh còn lại mà không tải lại từ đầu.";
          mStart.textContent = `Tải tiếp (${probeInfo.totalParts - probeInfo.cachedParts} phần còn lại)`;
          mProg.classList.remove("hidden");
          mFill.style.width = `${pct}%`;
          mLeft.textContent = `${cachedMb} / ${totalMb} MB`;
          mRight.textContent = `${probeInfo.cachedParts}/${probeInfo.totalParts} phần`;
          mPurge.classList.remove("hidden");
        } else {
          mTitle.textContent = "Tải Meiiie 1B v4 chạy trên CPU máy bạn";
          mLead.textContent = "Tải 1 lần 634.8 MB (chia 40 mảnh 16 MB hỗ trợ tải tiếp), tự lưu bộ nhớ đệm trình duyệt. Hoàn toàn riêng tư, 0 máy chủ suy luận.";
          mStart.textContent = "Tải & Khởi chạy (635 MB)";
          mProg.classList.add("hidden");
          mPurge.classList.add("hidden");
        }
      }
    }

    if (bannerEl) {
      if (engineState === "ready" || engineState === "generating") {
        bannerEl.classList.add("hidden");
        return;
      }
      bannerEl.classList.remove("hidden");
      const bTitle = bannerEl.querySelector("#mwbTitle");
      const bSub = bannerEl.querySelector("#mwbSub");
      const bStart = bannerEl.querySelector("#mwbStartBtn");
      const bPause = bannerEl.querySelector("#mwbPauseBtn");
      const bProg = bannerEl.querySelector("#mwbProgWrap");
      const bFill = bannerEl.querySelector("#mwbProgFill");
      const bLeft = bannerEl.querySelector("#mwbProgLeft");
      const bRight = bannerEl.querySelector("#mwbProgRight");
      const bNotice = bannerEl.querySelector("#mwbNotice");

      const noticeMsg = lastError || (deviceGuard.warn ? deviceGuard.text : "");
      if (noticeMsg) {
        bNotice.textContent = noticeMsg;
        bNotice.className = `meiiie-wasm-notice ${lastError ? "err" : "warn"}`;
      } else {
        bNotice.className = "meiiie-wasm-notice hidden";
      }

      if (engineState === "downloading" || engineState === "hydrating") {
        const pct = progressInfo.total ? Math.min(100, (progressInfo.loaded / progressInfo.total) * 100) : 0;
        const curMb = (progressInfo.loaded / (1024 * 1024)).toFixed(1);
        bTitle.textContent = customStatus || (engineState === "hydrating" ? "Đang nạp Meiiie 1B vào WASM..." : `Đang tải Meiiie 1B Q4 (${pct.toFixed(0)}%)`);
        bSub.textContent = "40 mảnh 16 MB · Tự lưu cache, tạm dừng không mất tiến độ.";
        bProg.classList.remove("hidden");
        bFill.style.width = `${pct.toFixed(1)}%`;
        bLeft.textContent = `${curMb} / ${totalMb} MB`;
        bRight.textContent = progressInfo.fromCacheNow
          ? `Cache ${progressInfo.part}/${progressInfo.totalParts}`
          : `${progressInfo.part}/${progressInfo.totalParts} · ${progressInfo.speedMb} MB/s${progressInfo.etaSec ? ` · ~${progressInfo.etaSec}s` : ""}`;
        bStart.classList.add("hidden");
        bPause.classList.toggle("hidden", engineState !== "downloading");
      } else {
        bPause.classList.add("hidden");
        bStart.classList.remove("hidden");
        bStart.disabled = !probeInfo.simdSupported;
        if (probeInfo.fullyCached) {
          bTitle.textContent = "Đã lưu sẵn Meiiie 1B v4 (634.8 MB)";
          bSub.textContent = "Chạy 100% cục bộ · Bấm Khởi chạy hoặc nhắn tin để nạp < 1s.";
          bStart.textContent = "Khởi chạy";
          bProg.classList.add("hidden");
        } else if (probeInfo.cachedParts > 0) {
          const pct = Math.round((probeInfo.cachedParts / probeInfo.totalParts) * 100);
          bTitle.textContent = `Đang tải dở ${probeInfo.cachedParts}/${probeInfo.totalParts} phần (${pct}%)`;
          bSub.textContent = "Bấm Tải tiếp để hoàn tất trọng số trên máy bạn.";
          bStart.textContent = "Tải tiếp";
          bProg.classList.remove("hidden");
          bFill.style.width = `${pct}%`;
          bLeft.textContent = `${cachedMb} / ${totalMb} MB`;
          bRight.textContent = `${probeInfo.cachedParts}/${probeInfo.totalParts} phần`;
        } else {
          bTitle.textContent = "Meiiie 1B v4 · Chạy trên CPU máy bạn";
          bSub.textContent = "Tải 1 lần 635 MB (40 mảnh tải tiếp được) · Riêng tư 100%.";
          bStart.textContent = "Tải & Chạy";
          bProg.classList.add("hidden");
        }
      }
    }
  }

  function bootUi() {
    ensureLifecycleElements();
    ensureWorker();
    syncLifecycleUi();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootUi, { once: true });
  } else {
    setTimeout(bootUi, 0);
  }

  function jsonResponse(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  function findAgent(id) {
    return DB.agents.find((a) => a.id === id);
  }

  async function handleLocalApi(urlObj, init) {
    const method = (init && init.method ? init.method : "GET").toUpperCase();
    let body = {};
    if (init && typeof init.body === "string" && init.body.trim()) {
      try { body = JSON.parse(init.body); } catch (_) {}
    }

    const p = urlObj.pathname;
    if (p === "/app/auth/config") return jsonResponse({ hosted: false, local: true });
    if (p === "/app/auth/me") {
      return jsonResponse({
        name: "Trên máy bạn · WASM SIMD128",
        email: "meiiie.holilihu.online · 100% riêng tư cục bộ",
        plan: "Meiiie 1B v4 On-Device",
        quota: { used: 0, daily: 0 },
      });
    }
    if (p === "/app/logout") return jsonResponse({ ok: true });
    if (!p.startsWith("/app/api")) return null;
    const sub = p.slice("/app/api".length) || "/";

    if (sub === "/state" && method === "GET") {
      return jsonResponse({
        workspaceId: DB.workspaceId,
        agents: DB.agents.map(hydrateAgent),
        pending: [],
        brief: null,
        ai: aiInfoFor(DB.defaultSelection),
        vapidPublicKey: "",
        outbound: {},
        secrets: [],
        pushSubscriptions: 0,
      });
    }

    if (sub === "/agents" && method === "POST") {
      const a = {
        id: uid("bot"),
        name: String(body.name || "Meiiie Mới").trim().slice(0, 40) || "Meiiie Mới",
        desc: String(body.desc || "Meiiie 1B v4 chạy trực tiếp bằng WASM trên máy bạn").trim().slice(0, 120),
        av: body.av || { shape: 7, color: 9 },
        pin: false,
        status: "idle",
        t: nowIso(),
        snip: "Sẵn sàng trò chuyện cục bộ.",
        modelSel: DB.defaultSelection || encodeSelection(defaultModelId, "chat"),
      };
      DB.agents.push(a);
      saveStore(DB);
      const hydrated = hydrateAgent(a);
      emitSSE("agent", hydrated);
      return jsonResponse(hydrated);
    }

    const agentMsgMatch = sub.match(/^\/agents\/([^/]+)\/messages$/);
    if (agentMsgMatch) {
      const id = decodeURIComponent(agentMsgMatch[1]);
      const agent = findAgent(id);
      if (!agent) return jsonResponse({ error: "not_found" }, 404);
      if (method === "GET") return jsonResponse(DB.messages[id] || []);
      if (method === "POST") {
        const text = String(body.text || "").trim();
        if (!text) return jsonResponse({ error: "empty" }, 400);
        const arr = DB.messages[id] || (DB.messages[id] = []);
        if (body.clientNonce) {
          const existing = arr.find((m) => m.clientNonce === body.clientNonce);
          if (existing) return jsonResponse(existing);
        }
        let quote;
        if (body.replyTo) {
          const orig = arr.find((m) => m.id === body.replyTo);
          if (orig) {
            quote = {
              id: orig.id,
              author: orig.role === "user" ? "Bạn" : agent.name,
              text: String(orig.text || "").slice(0, 280),
            };
          }
        }
        const taskId = uid("t");
        const userMsg = {
          id: uid("m"),
          agentId: id,
          role: "user",
          text,
          t: nowIso(),
          clientNonce: body.clientNonce || undefined,
          taskId,
          quote,
        };
        arr.push(userMsg);
        agent.t = userMsg.t;
        agent.snip = text.replace(/\s+/g, " ").slice(0, 90);
        saveStore(DB);
        emitSSE("message", userMsg);
        setTimeout(() => runMeiiieReply(agent, userMsg), 10);
        return jsonResponse(userMsg);
      }
    }

    const agentStopMatch = sub.match(/^\/agents\/([^/]+)\/stop$/);
    if (agentStopMatch && method === "POST") {
      if (wasmWorker) wasmWorker.postMessage({ type: "stop" });
      return jsonResponse({ ok: true });
    }

    const agentClearMatch = sub.match(/^\/agents\/([^/]+)\/clear$/);
    if (agentClearMatch && method === "POST") {
      const id = decodeURIComponent(agentClearMatch[1]);
      const agent = findAgent(id);
      if (!agent) return jsonResponse({ error: "not_found" }, 404);
      if (activeRun && activeRun.agent.id === id && wasmWorker) {
        wasmWorker.postMessage({ type: "stop" });
      }
      DB.messages[id] = [];
      agent.status = "idle";
      delete agent.activeModel;
      agent.snip = "Sẵn sàng cho phiên trò chuyện mới.";
      agent.t = nowIso();
      saveStore(DB);
      emitSSE("agent", hydrateAgent(agent));
      return jsonResponse({ ok: true });
    }

    const agentExtMatch = sub.match(/^\/agents\/([^/]+)\/ext$/);
    if (agentExtMatch) {
      const id = decodeURIComponent(agentExtMatch[1]);
      const agent = findAgent(id);
      if (!agent) return jsonResponse({ error: "not_found" }, 404);
      const menu = buildModelMenu();
      if (method === "GET") {
        return jsonResponse({
          workspaceId: DB.workspaceId,
          model: agent.modelSel || DB.defaultSelection,
          menu,
          thinking: false,
          folder: "",
          off: { web: true, computer: true, browser: true, mcp: true, bots: true, skills: true },
          skills: [],
          allSkills: [],
          mcp: [],
          mcpRevision: "0",
        });
      }
      if (method === "POST") {
        if (typeof body.model === "string") {
          agent.modelSel = body.model || DB.defaultSelection;
          saveStore(DB);
          emitSSE("agent", hydrateAgent(agent));
        }
        return jsonResponse({ ok: true, workspaceId: DB.workspaceId });
      }
    }

    const agentMemMatch = sub.match(/^\/agents\/([^/]+)\/memory(?:\/.*)?$/);
    if (agentMemMatch) {
      const id = decodeURIComponent(agentMemMatch[1]);
      const rev = "0".repeat(64);
      const items = DB.memory[id] || [];
      if (method === "POST" && body.text) {
        items.push({ text: String(body.text).slice(0, 400), by: "owner", t: nowIso() });
        DB.memory[id] = items;
        saveStore(DB);
      }
      return jsonResponse({ workspaceId: DB.workspaceId, revision: rev, teamRevision: rev, items, team: [] });
    }

    const agentSingleMatch = sub.match(/^\/agents\/([^/]+)$/);
    if (agentSingleMatch && method === "POST") {
      const id = decodeURIComponent(agentSingleMatch[1]);
      const agent = findAgent(id);
      if (!agent) return jsonResponse({ error: "not_found" }, 404);
      if (body.archived) {
        DB.agents = DB.agents.filter((a) => a.id !== id);
        delete DB.messages[id];
        saveStore(DB);
        emitSSE("archived", { id });
        return jsonResponse({ ok: true });
      }
      if (typeof body.name === "string" && body.name.trim()) agent.name = body.name.trim().slice(0, 40);
      if (typeof body.desc === "string") agent.desc = body.desc.trim().slice(0, 120);
      if (body.av && typeof body.av === "object") agent.av = body.av;
      if (typeof body.pin === "boolean") agent.pin = body.pin;
      saveStore(DB);
      const hydrated = hydrateAgent(agent);
      emitSSE("agent", hydrated);
      return jsonResponse(hydrated);
    }

    if (sub === "/models" && method === "GET") {
      const menu = buildModelMenu();
      return jsonResponse({
        defaultConfigured: true,
        providers: [
          {
            id: "meiiie-wasm",
            name: "Meiiie 1B · WebAssembly SIMD128",
            base: location.origin,
            models: menu.map((m) => m.label),
            hasKey: true,
          },
        ],
        models: menu,
        vision: "",
        browser: false,
      });
    }

    if (sub === "/quick-setup") {
      return jsonResponse({
        workspaceId: DB.workspaceId,
        available: false,
        providers: [],
        effective: aiInfoFor(DB.defaultSelection),
      });
    }

    if (sub === "/search" && method === "GET") {
      const q = (urlObj.searchParams.get("q") || "").trim().toLowerCase();
      const hits = [];
      if (q) {
        for (const a of DB.agents) {
          const msgs = DB.messages[a.id] || [];
          for (let i = msgs.length - 1; i >= 0; i--) {
            if (String(msgs[i].text || "").toLowerCase().includes(q)) {
              hits.push({ agentId: a.id, messageId: msgs[i].id, text: msgs[i].text.slice(0, 140), t: msgs[i].t });
              break;
            }
          }
        }
      }
      return jsonResponse({ hits });
    }

    if (sub === "/account/delete" && method === "POST") {
      try { localStorage.removeItem(STORE_KEY); } catch (_) {}
      DB = loadStore();
      return jsonResponse({ ok: true });
    }

    if (sub.startsWith("/schedules")) return jsonResponse({ schedules: [] });
    if (sub.startsWith("/pages")) return jsonResponse({ pages: [] });
    if (sub.startsWith("/skills")) return jsonResponse({ skills: [] });
    if (sub.startsWith("/activity")) return jsonResponse([]);
    if (sub.startsWith("/vault")) return jsonResponse({ workspaceId: DB.workspaceId, items: [] });
    if (sub.startsWith("/usage")) return jsonResponse({ workspaceId: DB.workspaceId, range: "7d", days: [], totals: { messages: 0, tokens: 0 } });
    if (sub.startsWith("/network")) return jsonResponse({ sessions: [], messages: [], unread: 0 });
    if (sub.startsWith("/cloud")) return jsonResponse({ available: false });

    return jsonResponse({ ok: true });
  }

  window.fetch = function (input, init) {
    try {
      const rawUrl = typeof input === "string" ? input : (input && input.url) || "";
      const u = new URL(rawUrl, location.origin);
      if (
        u.origin === location.origin &&
        (u.pathname.startsWith("/app/api") || u.pathname.startsWith("/app/auth") || u.pathname === "/app/logout")
      ) {
        return handleLocalApi(u, init);
      }
    } catch (_) {}
    return REAL_FETCH(input, init);
  };

  window.__MEIIIE_BRIDGE = {
    reset: () => {
      localStorage.removeItem(STORE_KEY);
      location.reload();
    },
    openDownloadModal: openLifecycleModal,
    workspaceId: () => DB.workspaceId,
  };
})();
