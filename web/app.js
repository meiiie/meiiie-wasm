const STORE_KEY = "meiiie.wasm.aurora.v1";
const params = new URLSearchParams(location.search);
const WEIGHTS_URL = params.get("weights") || "./meiiie_1b_v4_q4.mbin";
const TOKENIZER_URL = params.get("tokenizer") || "./tokenizer.json";
const WASM_URL = "./meiiie.wasm";

const BOTS = [
  {
    id: "poe",
    mode: "poe",
    name: "Meiiie · Hồn Tản Văn (PoE)",
    shortName: "Hồn Tản Văn (PoE)",
    subtitle: "Thấm chất văn · 2 nhánh",
    desc: "Hợp nhất 0.45 logP(<|tanvan|>) + 0.55 logP(BaseChat) trên trọng số gốc 25B sạch. Giọng tâm sự đời thường giàu chất văn.",
    starters: [
      "Hôm nay trời mưa buồn quá, nói gì đó cho mình đỡ nặng lòng đi.",
      "Viết một đoạn tả cảnh mùa đông thật sâu lắng xem.",
      "Bạn biết bài thơ nào hay về mùa thu không? Đọc cho mình nghe vài câu nhé.",
    ],
  },
  {
    id: "base",
    mode: "base",
    name: "Meiiie 1B · Bản Gốc 25B",
    shortName: "Bản Gốc 25B (1x)",
    subtitle: "Nhanh 1.7x · Gọn ý",
    desc: "Chạy đơn nhánh trên cùng trọng số gốc 25B sạch (đổi qua lại 0 giây), tốc độ nhanh hơn và bám sự thật tốt hơn.",
    starters: [
      "Ê Meiiie, tối nay trời mát ghê ha.",
      "Theo bạn, hạnh phúc thật sự là gì?",
      "Gợi ý giúp mình vài việc nhẹ nhàng để kết thúc một ngày mệt mỏi.",
    ],
  },
];

function starPoints(n, r, rot, r2) {
  const pts = [];
  const k = n * 2;
  for (let i = 0; i < k; i++) {
    const a = ((rot + (i * 360) / k) * Math.PI) / 180;
    const rr = i % 2 ? r2 : r;
    pts.push(`${(50 + rr * Math.cos(a)).toFixed(1)},${(50 + rr * Math.sin(a)).toFixed(1)}`);
  }
  return pts.join(" ");
}

function mascotSvg(botId, sizeClass = "") {
  if (botId === "base") {
    const pts = starPoints(5, 44, -90, 24);
    return `<svg class="mascot-svg ${sizeClass}" viewBox="0 0 100 100" aria-hidden="true">
      <polygon points="${pts}" fill="#1fa7a0" stroke="#1fa7a0" stroke-width="12" stroke-linejoin="round"/>
      <g class="mascot-eyes">
        <rect x="37" y="45" width="8.5" height="17" rx="4.25" fill="#ffffff"/>
        <rect x="54.5" y="45" width="8.5" height="17" rx="4.25" fill="#ffffff"/>
      </g>
    </svg>`;
  }
  return `<svg class="mascot-svg ${sizeClass}" viewBox="0 0 100 100" aria-hidden="true">
    <path d="M50 6C62 24 86 44 86 62a36 36 0 0 1-72 0C14 44 38 24 50 6Z" fill="#96590a"/>
    <g class="mascot-eyes">
      <rect x="37" y="51" width="8.5" height="17" rx="4.25" fill="#ffffff"/>
      <rect x="54.5" y="51" width="8.5" height="17" rx="4.25" fill="#ffffff"/>
    </g>
  </svg>`;
}

function loadHistory() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed;
    }
  } catch (_) {}
  return { poe: [], base: [] };
}

function saveHistory(data) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(data));
  } catch (_) {}
}

function formatTime(iso) {
  if (!iso) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return "Vừa xong";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} phút`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} giờ`;
  return `${Math.floor(diffSec / 86400)} ngày`;
}

function detectDeviceGuard() {
  const ua = navigator.userAgent || "";
  const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const memGb = Number(navigator.deviceMemory || 0);
  if (isIOS) {
    return {
      warn: true,
      text: "Safari iOS giới hạn RAM mỗi tab (~1 GB) nên nạp 635 MB có thể khiến tab tự tải lại. Trải nghiệm mượt nhất trên máy tính (Chrome/Edge/Firefox) hoặc Android RAM >= 8 GB.",
    };
  }
  if (memGb > 0 && memGb <= 4) {
    return {
      warn: true,
      text: `Thiết bị báo ~${memGb} GB RAM. Để tránh tràn bộ nhớ khi nạp 635 MB, hãy đóng bớt các tab khác trước khi tải.`,
    };
  }
  return { warn: false, text: "" };
}

const shell = document.getElementById("shell");
const statusChip = document.getElementById("statusChip");
const statusText = document.getElementById("statusText");
const mascotGrid = document.getElementById("mascotGrid");
const botList = document.getElementById("botList");
const searchInput = document.getElementById("searchInput");
const newChatBtn = document.getElementById("newChatBtn");

const lcCard = document.getElementById("lifecycleCard");
const lcTitle = document.getElementById("lcTitle");
const lcDesc = document.getElementById("lcDesc");
const lcNotice = document.getElementById("lcNotice");
const lcProgressWrap = document.getElementById("lcProgressWrap");
const lcProgressFill = document.getElementById("lcProgressFill");
const lcProgressLeft = document.getElementById("lcProgressLeft");
const lcProgressRight = document.getElementById("lcProgressRight");
const lcPrimaryBtn = document.getElementById("lcPrimaryBtn");
const lcPauseBtn = document.getElementById("lcPauseBtn");
const lcPurgeBtn = document.getElementById("lcPurgeBtn");

const backBtn = document.getElementById("backBtn");
const chatPill = document.getElementById("chatPill");
const chatAvatar = document.getElementById("chatAvatar");
const chatName = document.getElementById("chatName");
const chatStatus = document.getElementById("chatStatus");
const moreBtn = document.getElementById("moreBtn");
const messagesEl = document.getElementById("messages");
const quickInfo = document.getElementById("quickInfo");
const resetConvBtn = document.getElementById("resetConvBtn");
const switchBotBtn = document.getElementById("switchBotBtn");
const composer = document.getElementById("composer");
const sendBtn = document.getElementById("sendBtn");

const storageModal = document.getElementById("storageModal");
const modalCloseBtn = document.getElementById("modalCloseBtn");
const modalCacheState = document.getElementById("modalCacheState");
const modalSimdState = document.getElementById("modalSimdState");
const modalQuotaState = document.getElementById("modalQuotaState");
const modalPurgeBtn = document.getElementById("modalPurgeBtn");
const modalLoadBtn = document.getElementById("modalLoadBtn");

const worker = new Worker("./worker.js?v=2", { type: "module" });
const deviceGuard = detectDeviceGuard();

let historyByBot = loadHistory();
let activeBotId = "poe";
let engineState = "probing";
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
let lastError = "";
let pendingPromptAfterReady = null;
let activeRequestId = 0;
let activeStreamEl = null;
let activeStreamText = "";

function activeBot() {
  return BOTS.find((b) => b.id === activeBotId) || BOTS[0];
}

function setNotice(kind, text) {
  if (!text) {
    lcNotice.className = "lc-notice hidden";
    lcNotice.textContent = "";
    return;
  }
  lcNotice.className = `lc-notice ${kind}`;
  lcNotice.textContent = text;
}

function renderLifecycle() {
  const cachedMb = (probeInfo.cachedBytes / (1024 * 1024)).toFixed(0);
  const totalMb = (probeInfo.totalBytes / (1024 * 1024)).toFixed(1);
  modalSimdState.textContent = probeInfo.simdSupported ? "Hỗ trợ WASM SIMD128" : "Không hỗ trợ";
  modalCacheState.textContent = `${probeInfo.cachedParts}/${probeInfo.totalParts} phần (${cachedMb} / ${totalMb} MB)`;
  modalQuotaState.textContent = probeInfo.quotaBytes
    ? `${(probeInfo.usageBytes / (1024 * 1024)).toFixed(0)} MB / ${(probeInfo.quotaBytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
    : "Không rõ";

  if (engineState === "ready" || engineState === "generating") {
    statusChip.dataset.state = "ready";
    statusText.textContent = engineState === "generating" ? "Đang nghĩ..." : "Sẵn sàng · Local";
    lcCard.classList.add("hidden");
    modalLoadBtn.disabled = true;
    modalLoadBtn.textContent = "Đã sẵn sàng trong RAM";
    modalPurgeBtn.disabled = engineState === "generating";
  } else if (engineState === "downloading" || engineState === "hydrating") {
    statusChip.dataset.state = "downloading";
    statusText.textContent = engineState === "hydrating" ? "Đang khởi tạo..." : "Đang tải...";
    lcCard.classList.remove("hidden");
    lcProgressWrap.style.display = "block";
    lcPrimaryBtn.disabled = true;
    lcPauseBtn.style.display = engineState === "downloading" ? "" : "none";
    lcPurgeBtn.style.display = "none";
    modalLoadBtn.disabled = true;
  } else {
    statusChip.dataset.state = lastError ? "error" : "idle";
    statusText.textContent = probeInfo.fullyCached
      ? "Đã lưu · Bấm nạp"
      : probeInfo.cachedParts > 0
      ? `Tải dở ${probeInfo.cachedParts}/${probeInfo.totalParts}`
      : "Chưa tải · 635 MB";
    lcCard.classList.remove("hidden");
    lcPauseBtn.style.display = "none";
    lcPrimaryBtn.disabled = !probeInfo.simdSupported;
    modalLoadBtn.disabled = !probeInfo.simdSupported;

    if (!probeInfo.simdSupported) {
      lcTitle.textContent = "Trình duyệt chưa hỗ trợ WASM SIMD128";
      lcDesc.textContent = "Cần Chrome 91+, Edge 91+, Firefox 89+ hoặc Safari 16.4+ để chạy Meiiie-1B v4 trên trình duyệt.";
      setNotice("err", "Không thể khởi chạy trên trình duyệt quá cũ.");
      lcProgressWrap.style.display = "none";
      lcPurgeBtn.style.display = "none";
    } else if (probeInfo.fullyCached) {
      lcTitle.textContent = "Đã lưu đủ Meiiie 1B v4 trên máy bạn (634.8 MB)";
      lcDesc.textContent = "Nhấn Khởi chạy ngay hoặc gửi tin nhắn bất kỳ để nạp từ bộ nhớ đệm trong ~1 giây (0 MB tải mạng).";
      lcPrimaryBtn.textContent = "Khởi chạy ngay (< 1s)";
      modalLoadBtn.textContent = "Khởi chạy ngay (< 1s)";
      lcProgressWrap.style.display = "none";
      lcPurgeBtn.style.display = "";
      if (lastError) setNotice("err", lastError);
      else if (deviceGuard.warn) setNotice("warn", deviceGuard.text);
      else setNotice("ok", "40/40 mảnh trọng số đã lưu sẵn · Hoạt động 100% riêng tư trên máy bạn.");
    } else if (probeInfo.cachedParts > 0) {
      const pct = Math.round((probeInfo.cachedParts / probeInfo.totalParts) * 100);
      lcTitle.textContent = `Đã tải dở ${probeInfo.cachedParts}/${probeInfo.totalParts} phần (${pct}%)`;
      lcDesc.textContent = "Bấm Tải tiếp để nối từ phần còn lại mà không phải tải lại từ đầu.";
      lcPrimaryBtn.textContent = `Tải tiếp (${probeInfo.totalParts - probeInfo.cachedParts} phần còn lại)`;
      modalLoadBtn.textContent = "Tải tiếp";
      lcProgressWrap.style.display = "block";
      lcProgressFill.style.width = `${pct}%`;
      lcProgressLeft.textContent = `${cachedMb} / ${totalMb} MB`;
      lcProgressRight.textContent = `${probeInfo.cachedParts}/${probeInfo.totalParts} phần`;
      lcPurgeBtn.style.display = "";
      if (lastError) setNotice("err", lastError);
      else if (deviceGuard.warn) setNotice("warn", deviceGuard.text);
      else setNotice("", "");
    } else {
      lcTitle.textContent = "Chạy Meiiie 1B v4 trực tiếp trên CPU máy bạn";
      lcDesc.textContent = "Tải 1 lần duy nhất 634.8 MB (chia 40 mảnh hỗ trợ tải tiếp nếu rớt mạng), lưu bộ nhớ đệm trình duyệt. Không gửi dữ liệu lên máy chủ.";
      lcPrimaryBtn.textContent = "Tải & Khởi chạy (635 MB)";
      modalLoadBtn.textContent = "Tải & Khởi chạy (635 MB)";
      lcProgressWrap.style.display = "none";
      lcPurgeBtn.style.display = "none";
      if (lastError) setNotice("err", lastError);
      else if (deviceGuard.warn) setNotice("warn", deviceGuard.text);
      else setNotice("", "");
    }
  }
  renderChatHeaderAndComposer();
}

function renderHome() {
  const q = (searchInput.value || "").trim().toLowerCase();
  const filtered = BOTS.filter((b) => {
    if (!q) return true;
    const msgs = historyByBot[b.id] || [];
    return (
      b.name.toLowerCase().includes(q) ||
      b.desc.toLowerCase().includes(q) ||
      msgs.some((m) => String(m.content || "").toLowerCase().includes(q))
    );
  });

  mascotGrid.innerHTML = filtered
    .map(
      (b) => `<button type="button" class="mascot-tile ${b.id === activeBotId ? "active" : ""}" data-bot="${b.id}">
        ${mascotSvg(b.id)}
        <div class="mascot-label">${b.name}</div>
        <div class="mascot-sub">${b.subtitle}</div>
      </button>`
    )
    .join("");

  botList.innerHTML = filtered
    .map((b) => {
      const msgs = historyByBot[b.id] || [];
      const last = msgs[msgs.length - 1];
      const snip = last ? last.content.replace(/\s+/g, " ") : b.desc;
      const tm = last ? formatTime(last.t) : "Sẵn sàng";
      return `<button type="button" class="bot-row ${b.id === activeBotId ? "active" : ""}" data-bot="${b.id}">
        ${mascotSvg(b.id, "md")}
        <div class="bot-row-body">
          <div class="bot-row-top">
            <span class="bot-row-name">${b.name}</span>
            <span class="bot-row-time">${tm}</span>
          </div>
          <div class="bot-row-snip">${escapeHtml(snip)}</div>
        </div>
      </button>`;
    })
    .join("");

  for (const btn of document.querySelectorAll("[data-bot]")) {
    btn.onclick = () => openBot(btn.dataset.bot);
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderChatHeaderAndComposer() {
  const bot = activeBot();
  chatAvatar.innerHTML = mascotSvg(bot.id, "sm");
  chatName.textContent = bot.name;
  if (engineState === "generating") {
    chatStatus.textContent = "Đang viết bằng CPU máy bạn...";
  } else if (engineState === "ready") {
    chatStatus.textContent = `Đang dùng: ${bot.shortName} · WASM SIMD`;
  } else if (engineState === "downloading" || engineState === "hydrating") {
    chatStatus.textContent = "Đang nạp Meiiie 1B v4 vào trình duyệt...";
  } else if (probeInfo.fullyCached) {
    chatStatus.textContent = "Đã lưu sẵn 635 MB · Nhắn để nạp ngay";
  } else {
    chatStatus.textContent = "Chưa tải trọng số (635 MB lần đầu)";
  }

  const other = BOTS.find((b) => b.id !== bot.id);
  switchBotBtn.textContent = `Đổi sang ${other.shortName}`;
  quickInfo.textContent = `Meiiie 1B v4 · ${bot.shortName}`;

  const isGen = engineState === "generating";
  const isBusyLoad = engineState === "downloading" || engineState === "hydrating";
  composer.disabled = isGen || isBusyLoad || !probeInfo.simdSupported;
  composer.placeholder =
    engineState === "ready"
      ? `Hỏi ${bot.shortName}...`
      : probeInfo.fullyCached
      ? `Nhắn với ${bot.shortName} (tự nạp từ cache < 1s)...`
      : "Bấm Tải & Khởi chạy để trò chuyện trên máy bạn...";

  sendBtn.disabled = !probeInfo.simdSupported || isBusyLoad;
  sendBtn.title = isGen ? "Dừng" : "Gửi";
  sendBtn.innerHTML = isGen
    ? `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>`
    : `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>`;
}

function renderMessages() {
  const bot = activeBot();
  const msgs = historyByBot[bot.id] || [];
  if (!msgs.length) {
    messagesEl.innerHTML = `<div class="empty-chat">
      ${mascotSvg(bot.id)}
      <h2>${escapeHtml(bot.name)}</h2>
      <p>${escapeHtml(bot.desc)}</p>
      <div class="starters">
        ${bot.starters.map((s) => `<button type="button" class="starter-pill">${escapeHtml(s)}</button>`).join("")}
      </div>
    </div>`;
    for (const stBtn of messagesEl.querySelectorAll(".starter-pill")) {
      stBtn.onclick = () => submitText(stBtn.textContent);
    }
    return;
  }

  messagesEl.innerHTML = msgs
    .map((m, idx) => {
      const isUser = m.role === "user";
      const metaHtml = !isUser && m.meta
        ? `<div class="bubble-foot"><span>${escapeHtml(m.meta)}</span><button type="button" class="copy-btn" data-copy="${idx}">Sao chép</button></div>`
        : "";
      return `<div class="bubble-wrap ${isUser ? "user" : "bot"}">
        <div class="bubble">${escapeHtml(m.content)}</div>
        ${metaHtml}
      </div>`;
    })
    .join("");

  for (const cp of messagesEl.querySelectorAll(".copy-btn")) {
    cp.onclick = async () => {
      const i = Number(cp.dataset.copy);
      const item = (historyByBot[activeBotId] || [])[i];
      if (!item) return;
      try {
        await navigator.clipboard.writeText(item.content);
        cp.textContent = "Đã chép";
        setTimeout(() => { cp.textContent = "Sao chép"; }, 1200);
      } catch (_) {}
    };
  }
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function openBot(botId) {
  if (engineState === "generating") {
    worker.postMessage({ type: "stop" });
  }
  activeBotId = botId;
  shell.dataset.view = "chat";
  renderHome();
  renderChatHeaderAndComposer();
  renderMessages();
  if (engineState === "ready") composer.focus();
}

function startDownloadOrHydrate() {
  if (engineState === "downloading" || engineState === "hydrating" || engineState === "ready") return;
  lastError = "";
  setNotice("", "");
  engineState = "downloading";
  lcTitle.textContent = probeInfo.fullyCached
    ? "Đang nạp Meiiie 1B v4 từ bộ nhớ đệm trình duyệt..."
    : "Đang tải Meiiie 1B v4 Q4 (40 mảnh × 16 MB)...";
  lcDesc.textContent = "Bạn có thể bấm Tạm dừng bất cứ lúc nào, các mảnh đã tải sẽ được giữ nguyên.";
  renderLifecycle();
  const isDesktop = !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");
  worker.postMessage({
    type: "init",
    wasmUrl: WASM_URL,
    tokenizerUrl: TOKENIZER_URL,
    weightsUrl: WEIGHTS_URL,
    maxKvLen: isDesktop ? 1536 : 1024,
  });
}

function dispatchGenerate(text) {
  const bot = activeBot();
  const list = historyByBot[bot.id] || (historyByBot[bot.id] = []);
  list.push({ role: "user", content: text, t: new Date().toISOString() });
  saveHistory(historyByBot);
  renderHome();
  renderMessages();

  const wrap = document.createElement("div");
  wrap.className = "bubble-wrap bot";
  const bub = document.createElement("div");
  bub.className = "bubble";
  bub.textContent = "Đang nghĩ trên CPU máy bạn...";
  wrap.appendChild(bub);
  messagesEl.appendChild(wrap);
  messagesEl.scrollTop = messagesEl.scrollHeight;

  activeRequestId++;
  activeStreamEl = bub;
  activeStreamText = "";
  engineState = "generating";
  renderLifecycle();

  worker.postMessage({
    type: "generate",
    requestId: activeRequestId,
    mode: bot.mode,
    messages: list.slice(-10).map((m) => ({ role: m.role, content: m.content })),
  });
}

function submitText(raw) {
  const text = String(raw || "").trim();
  if (!text) return;
  if (engineState === "generating") return;
  if (engineState === "ready") {
    composer.value = "";
    composer.style.height = "auto";
    dispatchGenerate(text);
    return;
  }
  if (probeInfo.fullyCached) {
    composer.value = "";
    pendingPromptAfterReady = text;
    startDownloadOrHydrate();
    return;
  }
  composer.value = "";
  composer.style.height = "auto";
  pendingPromptAfterReady = text;
  shell.dataset.view = "home";
  startDownloadOrHydrate();
}

lcPrimaryBtn.onclick = () => startDownloadOrHydrate();
modalLoadBtn.onclick = () => {
  storageModal.classList.add("hidden");
  startDownloadOrHydrate();
};
lcPauseBtn.onclick = () => {
  lcPauseBtn.disabled = true;
  worker.postMessage({ type: "pause_download" });
};

function confirmAndPurge() {
  if (probeInfo.cachedParts > 0 && !confirm("Xóa toàn bộ 635 MB bộ nhớ đệm trọng số khỏi trình duyệt?")) return;
  storageModal.classList.add("hidden");
  lastError = "";
  engineState = "probing";
  worker.postMessage({ type: "clear_cache" });
}
lcPurgeBtn.onclick = confirmAndPurge;
modalPurgeBtn.onclick = confirmAndPurge;

statusChip.onclick = () => storageModal.classList.remove("hidden");
chatPill.onclick = () => storageModal.classList.remove("hidden");
moreBtn.onclick = () => storageModal.classList.remove("hidden");
modalCloseBtn.onclick = () => storageModal.classList.add("hidden");
storageModal.onclick = (e) => { if (e.target === storageModal) storageModal.classList.add("hidden"); };

backBtn.onclick = () => {
  shell.dataset.view = "home";
  renderHome();
};
newChatBtn.onclick = () => {
  openBot(activeBotId);
  resetConvBtn.click();
};
resetConvBtn.onclick = () => {
  if (engineState === "generating") worker.postMessage({ type: "stop" });
  historyByBot[activeBotId] = [];
  saveHistory(historyByBot);
  renderHome();
  renderMessages();
};
switchBotBtn.onclick = () => {
  const other = BOTS.find((b) => b.id !== activeBotId);
  if (other) openBot(other.id);
};

sendBtn.onclick = () => {
  if (engineState === "generating") {
    worker.postMessage({ type: "stop" });
    return;
  }
  submitText(composer.value);
};

composer.addEventListener("input", () => {
  composer.style.height = "auto";
  composer.style.height = `${Math.min(130, composer.scrollHeight)}px`;
});
composer.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    submitText(composer.value);
  }
});
searchInput.addEventListener("input", () => renderHome());

worker.onmessage = (ev) => {
  const msg = ev.data || {};
  if (msg.type === "probe_result") {
    probeInfo = msg;
    if (engineState === "probing" || engineState === "idle") {
      engineState = msg.ready ? "ready" : "idle";
    }
    lcPauseBtn.disabled = false;
    renderLifecycle();
  } else if (msg.type === "status") {
    if (msg.stage === "parse") engineState = "hydrating";
    lcTitle.textContent = msg.message;
    renderLifecycle();
  } else if (msg.type === "progress") {
    engineState = "downloading";
    const pct = msg.total ? Math.min(100, (msg.loaded / msg.total) * 100) : 0;
    lcProgressFill.style.width = `${pct.toFixed(1)}%`;
    const curMb = (msg.loaded / (1024 * 1024)).toFixed(1);
    const totMb = (msg.total / (1024 * 1024)).toFixed(1);
    lcProgressLeft.textContent = `${curMb} / ${totMb} MB (${pct.toFixed(0)}%)`;
    const speedPart = msg.fromCacheNow
      ? `Cache ${msg.part}/${msg.totalParts}`
      : `${msg.part}/${msg.totalParts} · ${msg.speedMb} MB/s${msg.etaSec ? ` · ~${msg.etaSec}s` : ""}`;
    lcProgressRight.textContent = speedPart;
    statusText.textContent = `${pct.toFixed(0)}% · ${msg.part}/${msg.totalParts}`;
  } else if (msg.type === "ready") {
    engineState = "ready";
    lastError = "";
    probeInfo.fullyCached = true;
    probeInfo.cachedParts = probeInfo.totalParts;
    probeInfo.cachedBytes = probeInfo.totalBytes;
    renderLifecycle();
    if (pendingPromptAfterReady) {
      const q = pendingPromptAfterReady;
      pendingPromptAfterReady = null;
      dispatchGenerate(q);
    } else {
      composer.focus();
    }
  } else if (msg.type === "paused") {
    engineState = "idle";
    pendingPromptAfterReady = null;
    lcPauseBtn.disabled = false;
    renderLifecycle();
  } else if (msg.type === "cache_cleared") {
    engineState = "idle";
    pendingPromptAfterReady = null;
    renderLifecycle();
  } else if (msg.type === "delta") {
    if (msg.requestId !== activeRequestId || !activeStreamEl) return;
    if (!activeStreamText) activeStreamEl.textContent = "";
    activeStreamText += msg.text;
    activeStreamEl.textContent = activeStreamText;
    messagesEl.scrollTop = messagesEl.scrollHeight;
  } else if (msg.type === "done") {
    if (msg.requestId !== activeRequestId) return;
    const finalOut = msg.content || activeStreamText || "(Meiiie chưa sinh được câu trả lời cho lượt này.)";
    const bot = activeBot();
    const list = historyByBot[bot.id] || (historyByBot[bot.id] = []);
    const meta = `${msg.tokens} tok · ${msg.tps} tok/s · Trên máy bạn`;
    list.push({ role: "assistant", content: finalOut, meta, t: new Date().toISOString() });
    if (list.length > 60) historyByBot[bot.id] = list.slice(-60);
    saveHistory(historyByBot);
    activeStreamEl = null;
    activeStreamText = "";
    engineState = "ready";
    renderHome();
    renderLifecycle();
    renderMessages();
    composer.focus();
  } else if (msg.type === "error") {
    lastError = msg.message || "Đã xảy ra lỗi không xác định.";
    pendingPromptAfterReady = null;
    if (engineState === "generating") {
      engineState = "ready";
      if (activeStreamEl) activeStreamEl.textContent = `Lỗi: ${lastError}`;
      activeStreamEl = null;
    } else {
      engineState = "idle";
    }
    lcPauseBtn.disabled = false;
    renderLifecycle();
  }
};

renderHome();
renderChatHeaderAndComposer();
renderMessages();
renderLifecycle();
worker.postMessage({ type: "probe" });
