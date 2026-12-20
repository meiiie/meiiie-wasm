const BYTE_TO_CHAR = new Array(256);
const CHAR_TO_BYTE = new Map();

(function initByteTables() {
  const bs = [];
  for (let b = 33; b <= 126; b++) bs.push(b);
  for (let b = 161; b <= 172; b++) bs.push(b);
  for (let b = 174; b <= 255; b++) bs.push(b);
  const cs = bs.slice();
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (!bs.includes(b)) {
      bs.push(b);
      cs.push(256 + n);
      n++;
    }
  }
  for (let i = 0; i < bs.length; i++) {
    const ch = String.fromCharCode(cs[i]);
    BYTE_TO_CHAR[bs[i]] = ch;
    CHAR_TO_BYTE.set(ch, bs[i]);
  }
})();

const GPT2_PAT = /'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+/gu;

export class MeiiieTokenizer {
  constructor(json) {
    this.vocab = new Map(Object.entries(json.model.vocab));
    this.idToToken = new Array(this.vocab.size);
    for (const [tok, id] of this.vocab.entries()) {
      this.idToToken[id] = tok;
    }
    this.specials = new Map();
    this.specialIds = new Set();
    for (const item of json.added_tokens || []) {
      this.specials.set(item.content, item.id);
      this.idToToken[item.id] = item.content;
      if (item.special) this.specialIds.add(item.id);
    }
    const specialList = Array.from(this.specials.keys())
      .sort((a, b) => b.length - a.length)
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    this.specialRe = specialList.length ? new RegExp(`(${specialList.join("|")})`, "g") : null;

    this.bpeRanks = new Map();
    const merges = json.model.merges || [];
    for (let i = 0; i < merges.length; i++) {
      const m = merges[i];
      const key = Array.isArray(m) ? `${m[0]}\u0000${m[1]}` : m.replace(" ", "\u0000");
      this.bpeRanks.set(key, i);
    }
    this.bpeCache = new Map();
    this.utf8Enc = new TextEncoder();
    this.utf8Dec = new TextDecoder("utf-8", { fatal: false });
    this.eosId = this.specials.get("<eos>") ?? 3;
    this.endId = this.specials.get("<|end|>") ?? 7;
    this.stopIds = [this.eosId, this.endId];
  }

  bpe(token) {
    const cached = this.bpeCache.get(token);
    if (cached !== undefined) return cached;
    let word = Array.from(token);
    if (word.length <= 1) {
      this.bpeCache.set(token, word);
      return word;
    }
    while (word.length > 1) {
      let bestRank = Infinity;
      let bestIdx = -1;
      for (let i = 0; i < word.length - 1; i++) {
        const rank = this.bpeRanks.get(`${word[i]}\u0000${word[i + 1]}`);
        if (rank !== undefined && rank < bestRank) {
          bestRank = rank;
          bestIdx = i;
        }
      }
      if (bestIdx === -1) break;
      const first = word[bestIdx];
      const second = word[bestIdx + 1];
      const next = [];
      for (let i = 0; i < word.length; ) {
        if (i < word.length - 1 && word[i] === first && word[i + 1] === second) {
          next.push(first + second);
          i += 2;
        } else {
          next.push(word[i]);
          i += 1;
        }
      }
      word = next;
    }
    if (this.bpeCache.size < 32768) this.bpeCache.set(token, word);
    return word;
  }

  encode(text) {
    const norm = String(text || "").normalize("NFC");
    if (!norm) return [];
    const parts = this.specialRe ? norm.split(this.specialRe) : [norm];
    const ids = [];
    for (const part of parts) {
      if (!part) continue;
      const spId = this.specials.get(part);
      if (spId !== undefined) {
        ids.push(spId);
        continue;
      }
      const matches = part.match(GPT2_PAT) || [];
      for (const piece of matches) {
        const bytes = this.utf8Enc.encode(piece);
        let mapped = "";
        for (let i = 0; i < bytes.length; i++) mapped += BYTE_TO_CHAR[bytes[i]];
        for (const sub of this.bpe(mapped)) {
          const id = this.vocab.get(sub);
          if (id !== undefined) ids.push(id);
        }
      }
    }
    return ids;
  }

  decode(ids, skipSpecial = true) {
    const bytes = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (skipSpecial && this.specialIds.has(id)) continue;
      const tok = this.idToToken[id];
      if (!tok) continue;
      if (this.specialIds.has(id)) {
        const sb = this.utf8Enc.encode(tok);
        for (let j = 0; j < sb.length; j++) bytes.push(sb[j]);
        continue;
      }
      for (const ch of tok) {
        const b = CHAR_TO_BYTE.get(ch);
        if (b !== undefined) bytes.push(b);
      }
    }
    return this.utf8Dec.decode(new Uint8Array(bytes));
  }
}
