export function setup(ctx) {
  const DEFAULT_USD_TO_KRW = 1325;
  const MGMT_KEY_STORAGE = "spindle_or_mgmt_key_v1";
  const FX_CACHE_STORAGE = "spindle_fx_usd_krw_v1";
  const RECEIPT_CACHE_STORAGE = "spindle_exact_receipts_v1";

  let exactStore = {};
  try {
    exactStore = JSON.parse(localStorage.getItem(RECEIPT_CACHE_STORAGE) || "{}");
  } catch (_) {}

  function saveExactStore() {
    try {
      const keys = Object.keys(exactStore);
      if (keys.length > 300) {
        keys.slice(0, keys.length - 300).forEach((k) => delete exactStore[k]);
      }
      localStorage.setItem(RECEIPT_CACHE_STORAGE, JSON.stringify(exactStore));
    } catch (_) {}
  }

  function getMgmtKey() {
    try {
      return (localStorage.getItem(MGMT_KEY_STORAGE) || "").trim();
    } catch (_) {
      return "";
    }
  }

  function setMgmtKey(key) {
    try {
      localStorage.setItem(MGMT_KEY_STORAGE, (key || "").trim());
    } catch (_) {}
  }

  function makeContentKey(text) {
    const clean = (text || "").replace(/\s+/g, "").slice(0, 120);
    let hash = 0;
    for (let i = 0; i < clean.length; i++) {
      hash = (hash << 5) - hash + clean.charCodeAt(i);
      hash |= 0;
    }
    return "msg_" + Math.abs(hash);
  }

  // 실시간 USD -> KRW 환율 조회 (1시간 캐시)
  async function getLiveUsdToKrw() {
    try {
      const cached = JSON.parse(localStorage.getItem(FX_CACHE_STORAGE) || "null");
      if (cached && cached.rate && Date.now() - cached.ts < 3600 * 1000) {
        return { rate: cached.rate, isLive: true };
      }
    } catch (_) {}

    try {
      const res = await fetch("https://open.er-api.com/v6/latest/USD");
      if (res.ok) {
        const json = await res.json();
        const rate = json?.rates?.KRW;
        if (typeof rate === "number" && rate > 500) {
          localStorage.setItem(FX_CACHE_STORAGE, JSON.stringify({ rate, ts: Date.now() }));
          return { rate, isLive: true };
        }
      }
    } catch (_) {}

    try {
      const res = await fetch("https://api.frankfurter.app/latest?from=USD&to=KRW");
      if (res.ok) {
        const json = await res.json();
        const rate = json?.rates?.KRW;
        if (typeof rate === "number" && rate > 500) {
          localStorage.setItem(FX_CACHE_STORAGE, JSON.stringify({ rate, ts: Date.now() }));
          return { rate, isLive: true };
        }
      }
    } catch (_) {}

    return { rate: DEFAULT_USD_TO_KRW, isLive: false };
  }

  // Management Key로 OpenRouter 실제 활동/정산 내역 조회
  async function fetchOpenRouterActivity() {
    const mgmtKey = getMgmtKey();
    if (!mgmtKey) return { error: "NO_KEY" };

    try {
      const res = await fetch("https://openrouter.ai/api/v1/activity", {
        headers: {
          Authorization: `Bearer ${mgmtKey}`
        }
      });
      if (!res.ok) return { error: `HTTP_${res.status}` };
      const json = await res.json();
      const list = json.data || [];
      if (list.length === 0) return { error: "EMPTY" };

      const latest = list[0];
      return {
        model: latest.model || "Unknown Model",
        promptTokens: latest.prompt_tokens || 0,
        cachedTokens: latest.cached_tokens || 0,
        completionTokens: latest.completion_tokens || 0,
        reasoningTokens: latest.reasoning_tokens || 0,
        usdCost: typeof latest.usage === "number" ? latest.usage : 0,
        isExact: true
      };
    } catch (_) {
      return { error: "NETWORK" };
    }
  }

  // fallback용 통계창 읽기
  async function readFallbackStats(statsBtn, msgContainer) {
    const rawText = (msgContainer?.innerText || "").trim();
    const estOutput = Math.max(10, Math.round(rawText.length * 0.75));
    let detectedModel = "google/gemini-3-flash-preview";
    let promptTokens = 18500;

    if (statsBtn) {
      const hideStyle = document.createElement("style");
      hideStyle.textContent = `[role="dialog"], [class*="modal" i], [class*="drawer" i] { opacity: 0 !important; }`;
      document.head.appendChild(hideStyle);
      try {
        statsBtn.click();
        await new Promise((r) => setTimeout(r, 160));
        const txt = document.body.innerText || "";
        const mMatch = txt.match(/openrouter\s*\/\s*([^\s\n]+)/i);
        if (mMatch) detectedModel = mMatch[1].trim();
        const tMatch = txt.match(/([\d,]+)\s*토큰\s*\/\s*[\d,]+/);
        if (tMatch) promptTokens = parseInt(tMatch[1].replace(/,/g, ""), 10) || promptTokens;
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 50));
      hideStyle.remove();
    }

    return {
      model: detectedModel,
      promptTokens,
      cachedTokens: 0,
      completionTokens: estOutput,
      reasoningTokens: 0,
      usdCost: (promptTokens / 1e6) * 0.5 + (estOutput / 1e6) * 3.0,
      isExact: false
    };
  }

  function openReceiptModal(data, status = "READY", onRefresh = null, fxInfo = null, errReason = "") {
    const existing = document.getElementById("spindle-receipt-modal");
    if (existing) existing.remove();

    const modal = document.createElement("div");
    modal.id = "spindle-receipt-modal";
    modal.setAttribute(
      "style",
      [
        "position: fixed !important",
        "inset: 0 !important",
        "width: 100vw !important",
        "height: 100vh !important",
        "background: rgba(10, 10, 14, 0.82) !important",
        "backdrop-filter: blur(8px) !important",
        "z-index: 2147483647 !important",
        "display: flex !important",
        "align-items: center !important",
        "justify-content: center !important",
        "padding: 20px !important",
        "box-sizing: border-box !important",
        "pointer-events: auto !important"
      ].join(";")
    );

    if (status === "LOADING") {
      modal.innerHTML = `
        <div style="
          width:100%; max-width:300px; background:#1b1a22; border:1px solid rgba(255,255,255,0.1);
          border-radius:18px; padding:26px 20px; color:#f3f4f6; text-align:center;
          font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        ">
          <div style="font-size:15px; font-weight:600; margin-bottom:6px;">OpenRouter 실제 정산 조회 중...</div>
          <div style="font-size:12px; color:#9ca3af;">잠시만 기다려 주세요</div>
        </div>
      `;
      document.documentElement.appendChild(modal);
      return;
    }

    if (status === "SETUP_KEY") {
      modal.innerHTML = `
        <div style="
          width: 100%; max-width: 340px; background: #1b1a22;
          border: 1px solid rgba(168, 85, 247, 0.35); border-radius: 18px;
          padding: 22px 20px; color: #f3f4f6;
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
          box-shadow: 0 24px 48px rgba(0, 0, 0, 0.7);
        ">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
            <span style="font-size:16px; font-weight:700; color:#ffffff;">Management Key 연결</span>
            <button id="spindle-receipt-close" type="button" style="
              background:transparent; border:none; color:#9ca3af; font-size:20px; cursor:pointer;
            ">✕</button>
          </div>
          <div style="font-size:12px; color:#9ca3af; line-height:1.5; margin-bottom:14px;">
            OpenRouter → Settings → <b>Management Keys</b>에서 발급한 키를 입력하세요. (일반 API 키가 아닌 Management Key여야 실제 청구액이 조회됩니다)
          </div>
          <input id="spindle-or-key-input" type="password" placeholder="sk-or-v1-..." value="${getMgmtKey()}" style="
            width:100%; box-sizing:border-box; background:#121118; border:1px solid #374151;
            border-radius:10px; padding:11px 12px; color:#fff; font-size:13px; outline:none; margin-bottom:12px;
          " />
          <button id="spindle-or-key-save" type="button" style="
            width:100%; padding:11px 0; border-radius:10px; border:none;
            background:#8b5cf6; color:#fff; font-size:14px; font-weight:600; cursor:pointer;
          ">저장하고 실제 정산 불러오기</button>
        </div>
      `;
      document.documentElement.appendChild(modal);

      const close = () => modal.remove();
      modal.querySelector("#spindle-receipt-close").addEventListener("click", close);
      modal.addEventListener("click", (e) => {
        if (e.target === modal) close();
      });
      modal.querySelector("#spindle-or-key-save").addEventListener("click", async (e) => {
        e.stopPropagation();
        const val = modal.querySelector("#spindle-or-key-input").value.trim();
        if (!val) return;
        setMgmtKey(val);
        if (onRefresh) await onRefresh(true);
      });
      return;
    }

    const rate = fxInfo?.rate || DEFAULT_USD_TO_KRW;
    const isLiveFx = Boolean(fxInfo?.isLive);
    const krwValue = Math.round(data.usdCost * rate);
    const usdFormatted = `$${data.usdCost.toFixed(5)}`;

    const cacheTag =
      data.cachedTokens > 0
        ? ` <span style="color:#34d399;font-size:12px;">(캐시 ${data.cachedTokens.toLocaleString()})</span>`
        : "";
    const reasonTag =
      data.reasoningTokens > 0
        ? ` <span style="color:#a78bfa;font-size:12px;">(추론 ${data.reasoningTokens.toLocaleString()})</span>`
        : "";

    modal.innerHTML = `
      <div style="
        width: 100%; max-width: 340px; background: #1b1a22;
        border: 1px solid rgba(255, 255, 255, 0.1); border-radius: 18px;
        padding: 22px 20px; color: #f3f4f6;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        box-shadow: 0 24px 48px rgba(0, 0, 0, 0.65);
      ">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:18px;">
          <span style="font-size:17px; font-weight:700; color:#ffffff;">청구 내역</span>
          <div style="display:flex; align-items:center; gap:6px;">
            <button id="spindle-receipt-sync" type="button" style="
              background:#262433; border:1px solid #374151; border-radius:8px; color:#c4b5fd;
              font-size:11px; padding:4px 8px; cursor:pointer;
            ">새로고침</button>
            <button id="spindle-receipt-key-edit" type="button" style="
              background:#262433; border:1px solid #374151; border-radius:8px; color:#9ca3af;
              font-size:11px; padding:4px 8px; cursor:pointer;
            ">OR 키</button>
            <button id="spindle-receipt-close" type="button" style="
              background:transparent; border:none; color:#9ca3af; font-size:20px; cursor:pointer; padding:2px 6px;
            ">✕</button>
          </div>
        </div>

        <div style="display:flex; flex-direction:column; gap:13px; font-size:14px;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <span style="color:#9ca3af;">모델</span>
            <span style="font-weight:600; color:#e5e7eb; max-width:205px; text-align:right; word-break:break-all;">
              ${data.model}
            </span>
          </div>

          <div style="display:flex; justify-content:space-between; align-items:center;">
            <span style="color:#9ca3af;">입력 토큰</span>
            <span style="font-weight:600; color:#ffffff;">
              ${data.promptTokens.toLocaleString()} 토큰${cacheTag}
            </span>
          </div>

          <div style="display:flex; justify-content:space-between; align-items:center;">
            <span style="color:#9ca3af;">출력 토큰</span>
            <span style="font-weight:600; color:#ffffff;">
              ${data.completionTokens.toLocaleString()} 토큰${reasonTag}
            </span>
          </div>

          <div style="height:1px; background:rgba(255,255,255,0.08); margin:2px 0;"></div>

          <div style="display:flex; justify-content:space-between; align-items:center;">
            <span style="color:#9ca3af;">달러 (USD)</span>
            <span style="font-weight:700; color:#a78bfa; font-size:15px;">
              ${usdFormatted}
            </span>
          </div>

          <div style="
            background:#25232e; border-radius:12px; padding:12px 14px;
            display:flex; justify-content:space-between; align-items:center; margin-top:2px;
          ">
            <span style="color:#d1d5db; font-weight:600;">원화 환산</span>
            <span style="font-size:17px; font-weight:700; color:#ffffff;">
              약 ${krwValue.toLocaleString()}원
            </span>
          </div>
        </div>

        <div style="margin-top:12px; text-align:right; font-size:11px; color:#6b7280;">
          ${data.isExact ? "OpenRouter 실제 정산" : `키 미연결/오류(${errReason || "추정"})`} · ${isLiveFx ? "실시간 환율" : "기본 환율"} 1$ = ${rate.toLocaleString(undefined, { maximumFractionDigits: 1 })}원
        </div>
      </div>
    `;

    document.documentElement.appendChild(modal);

    const close = () => modal.remove();
    modal.querySelector("#spindle-receipt-close").addEventListener("click", (e) => {
      e.stopPropagation();
      close();
    });
    modal.querySelector("#spindle-receipt-key-edit").addEventListener("click", (e) => {
      e.stopPropagation();
      openReceiptModal(null, "SETUP_KEY", onRefresh, fxInfo);
    });
    modal.querySelector("#spindle-receipt-sync").addEventListener("click", async (e) => {
      e.stopPropagation();
      if (onRefresh) await onRefresh(true);
    });
    modal.addEventListener("click", (e) => {
      if (e.target === modal) close();
    });
  }

  function injectReceiptButtons() {
    const toolbars = document.querySelectorAll("div, nav");
    for (const bar of toolbars) {
      if (bar.dataset.spindleReceiptBar === "1") continue;

      const buttons = Array.from(bar.children).filter((el) => el.tagName === "BUTTON");
      if (buttons.length < 5 || buttons.length > 9) continue;
      if (!buttons.every((btn) => btn.querySelector("svg"))) continue;

      const statsBtn = buttons[buttons.length - 2];
      const trashBtn = buttons[buttons.length - 1];
      if (!statsBtn || !trashBtn) continue;

      bar.dataset.spindleReceiptBar = "1";

      const receiptBtn = document.createElement("button");
      receiptBtn.type = "button";
      receiptBtn.title = "청구 내역(영수증)";
      receiptBtn.className = statsBtn.className;
      receiptBtn.style.cssText = statsBtn.style.cssText;
      receiptBtn.innerHTML = `
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24"
             fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/>
          <path d="M8 7h8"/>
          <path d="M8 11h8"/>
          <path d="M8 15h5"/>
        </svg>
      `;

      receiptBtn.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();

        const msgContainer =
          bar.closest("[class*='message' i], [data-message-id], article, li") ||
          bar.parentElement?.parentElement;
        const rawText = (msgContainer?.innerText || "").trim();
        const key = makeContentKey(rawText);

        const loadAndShow = async (forceRefresh = false) => {
          if (!getMgmtKey()) {
            openReceiptModal(null, "SETUP_KEY", loadAndShow);
            return;
          }

          if (!forceRefresh && exactStore[key]) {
            const fxInfo = await getLiveUsdToKrw();
            openReceiptModal(exactStore[key], "READY", loadAndShow, fxInfo);
            return;
          }

          openReceiptModal(null, "LOADING");
          const [liveData, fxInfo] = await Promise.all([
            fetchOpenRouterActivity(),
            getLiveUsdToKrw()
          ]);

          if (liveData && !liveData.error) {
            exactStore[key] = liveData;
            saveExactStore();
            openReceiptModal(liveData, "READY", loadAndShow, fxInfo);
          } else {
            const fbData = await readFallbackStats(statsBtn, msgContainer);
            openReceiptModal(fbData, "READY", loadAndShow, fxInfo, liveData?.error || "ERR");
          }
        };

        await loadAndShow(false);
      });

      bar.insertBefore(receiptBtn, trashBtn);
    }
  }

  let timer = null;
  const observer = new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(injectReceiptButtons, 200);
  });

  injectReceiptButtons();
  observer.observe(document.body, { childList: true, subtree: true });
}
