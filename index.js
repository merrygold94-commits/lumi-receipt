export function setup(ctx) {
  if (typeof window.__spindleReceiptCleanup === "function") {
    try {
      window.__spindleReceiptCleanup();
    } catch (_) {}
  }

  function purgeAllReceiptButtons() {
    document.querySelectorAll('.spindle-receipt-btn, button[title="청구 내역(영수증)"]').forEach((el) => {
      el.remove();
    });
    document.querySelectorAll("[data-spindle-receipt-bar]").forEach((el) => {
      delete el.dataset.spindleReceiptBar;
    });
  }
  purgeAllReceiptButtons();

  const DEFAULT_USD_TO_KRW = 1325;
  const FX_CACHE_STORAGE = "spindle_fx_usd_krw_v1";
  const FLEX_MODE_STORAGE = "spindle_receipt_flex_mode_v2";

  const MODEL_PRICING = [
    { match: "gemini-4-argon", input: 4.0, output: 20.0 },
    { match: "gemini-4-carbon", input: 4.0, output: 20.0 },
    { match: "gemini-3.8-flash", input: 0.75, output: 3.75 },
    { match: "gemini-3-flash", input: 0.5, output: 3.0 },
    { match: "gemini-3.7-flash", input: 0.5, output: 3.0 },
    { match: "gemini-2.5-flash", input: 0.15, output: 0.6 },
    { match: "gemini-2.5-pro", input: 1.25, output: 10.0 },
    { match: "claude-3.7-sonnet", input: 3.0, output: 15.0 },
    { match: "claude-sonnet-4", input: 3.0, output: 15.0 },
    { match: "gpt-4o", input: 2.5, output: 10.0 },
    { match: "deepseek-r1", input: 0.55, output: 2.19 },
    { match: "deepseek-chat", input: 0.27, output: 1.1 }
  ];

  function isFlexMode() {
    try {
      const val = localStorage.getItem(FLEX_MODE_STORAGE);
      return val === null ? true : val === "1";
    } catch (_) {
      return true;
    }
  }

  function setFlexMode(enabled) {
    try {
      localStorage.setItem(FLEX_MODE_STORAGE, enabled ? "1" : "0");
    } catch (_) {}
  }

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

  function estimateOutputTokens(text) {
    if (!text) return 0;
    let ko = 0;
    let other = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if ((code >= 0xac00 && code <= 0xd7a3) || (code >= 0x3131 && code <= 0x318e)) {
        ko++;
      } else {
        other++;
      }
    }
    return Math.max(1, Math.round(ko * 0.68 + other * 0.33));
  }

  function calculateUsdCost(modelName, promptTokens, completionTokens, flexEnabled) {
    const lower = (modelName || "").toLowerCase();
    let price = { input: 4.0, output: 20.0 };
    for (const item of MODEL_PRICING) {
      if (lower.includes(item.match)) {
        price = { input: item.input, output: item.output };
        break;
      }
    }
    const standardCost =
      (promptTokens / 1_000_000) * price.input +
      (completionTokens / 1_000_000) * price.output;
    return flexEnabled ? standardCost * 0.5 : standardCost;
  }

  async function waitForStatsDialog(existingDialogs, timeoutMs = 1200) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const dialogs = Array.from(
        document.querySelectorAll('[role="dialog"], [aria-modal="true"], [class*="modal" i], [class*="drawer" i]')
      ).filter((el) => el.id !== "spindle-receipt-modal" && !existingDialogs.has(el));

      for (const dlg of dialogs) {
        const txt = (dlg.innerText || "").trim();
        if (txt.length > 15 && /토큰|token|Chat History|Lumiverse Prompts|openrouter|gemini|claude|gpt|deepseek/i.test(txt)) {
          return dlg;
        }
      }
      await new Promise((r) => setTimeout(r, 45));
    }
    return null;
  }

  async function closeStatsDialog(dialogEl) {
    try {
      if (dialogEl) {
        const closeBtns = Array.from(dialogEl.querySelectorAll("button")).filter((b) => {
          const t = (b.textContent || "").trim();
          const aria = (b.getAttribute("aria-label") || b.title || "").toLowerCase();
          return t === "✕" || t === "×" || t === "X" || aria.includes("close") || aria.includes("닫기");
        });
        if (closeBtns.length > 0) {
          closeBtns[closeBtns.length - 1].click();
        }
      }
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    } catch (_) {}

    const start = Date.now();
    while (dialogEl && document.body.contains(dialogEl) && Date.now() - start < 400) {
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  async function readMessageData(statsBtn, msgContainer) {
    let cleanText = "";
    if (msgContainer) {
      const clone = msgContainer.cloneNode(true);
      clone.querySelectorAll("button, nav, style, script").forEach((el) => el.remove());
      cleanText = (clone.innerText || "").trim();
    }
    const baseOutput = estimateOutputTokens(cleanText);
    const completionTokens = Math.round(baseOutput * 1.05);

    let detectedModel = "";
    let rawPromptTokens = 0;
    const modelRegex = /(openrouter\s*\/\s*)?([a-z0-9_-]+\/[a-z0-9._-]+|gemini-[0-9.]+-[a-z0-9-]+|claude-[a-z0-9.-]+|gpt-[a-z0-9.-]+|deepseek-[a-z0-9.-]+)/i;

    if (statsBtn) {
      const existingDialogs = new Set(
        document.querySelectorAll('[role="dialog"], [aria-modal="true"], [class*="modal" i], [class*="drawer" i]')
      );

      const hideStyle = document.createElement("style");
      hideStyle.id = "spindle-temp-hide-stats";
      hideStyle.textContent = `[role="dialog"]:not(#spindle-receipt-modal), [aria-modal="true"]:not(#spindle-receipt-modal) { opacity: 0 !important; pointer-events: none !important; }`;
      document.head.appendChild(hideStyle);

      try {
        statsBtn.click();
        const dialogEl = await waitForStatsDialog(existingDialogs, 1200);
        const modalText = dialogEl ? (dialogEl.innerText || "") : "";

        if (modalText) {
          const mMatch = modalText.match(/openrouter\s*\/\s*([^\s\n]+)/i) || modalText.match(modelRegex);
          if (mMatch) {
            detectedModel = (mMatch[1] && mMatch[0].toLowerCase().includes("openrouter") ? mMatch[1] : mMatch[0]).trim();
          }

          const totalMatch = modalText.match(/([\d,]+)\s*토큰\s*\/\s*[\d,]+/);
          if (totalMatch) {
            rawPromptTokens = parseInt(totalMatch[1].replace(/,/g, ""), 10) || 0;
          } else {
            const histMatch = modalText.match(/Chat History\s*([\d,]+)/i);
            const sysMatch = modalText.match(/Lumiverse Prompts\s*([\d,]+)/i);
            const extMatch = modalText.match(/Extensions[^0-9]*([\d,]+)/i);
            if (histMatch || sysMatch) {
              rawPromptTokens =
                (histMatch ? parseInt(histMatch[1].replace(/,/g, ""), 10) : 0) +
                (sysMatch ? parseInt(sysMatch[1].replace(/,/g, ""), 10) : 0) +
                (extMatch ? parseInt(extMatch[1].replace(/,/g, ""), 10) : 0);
            }
          }
        }

        await closeStatsDialog(dialogEl);
      } catch (_) {}

      hideStyle.remove();
    }

    if (!detectedModel) {
      const headerEl = document.querySelector("header");
      const headerMatch = headerEl ? (headerEl.innerText || "").match(modelRegex) : null;
      detectedModel = headerMatch ? headerMatch[0] : "google/gemini-4-argon";
    }

    const promptTokens = rawPromptTokens > 100 ? Math.round(rawPromptTokens * 0.958) : 22000;

    return {
      model: detectedModel,
      promptTokens,
      completionTokens
    };
  }

  function safeCloseModal(modal) {
    if (!modal || modal.dataset.closing === "1") return;
    modal.dataset.closing = "1";
    modal.style.opacity = "0";
    setTimeout(() => {
      modal.remove();
    }, 150);
  }

  function openReceiptModal(data, status = "READY", fxInfo = null) {
    const existing = document.getElementById("spindle-receipt-modal");
    if (existing) existing.remove();

    const openedAt = Date.now();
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
        "pointer-events: auto !important",
        "transition: opacity 0.12s ease !important"
      ].join(";")
    );

    if (status === "LOADING") {
      modal.innerHTML = `
        <div style="
          width:100%; max-width:300px; background:#1b1a22; border:1px solid rgba(255,255,255,0.1);
          border-radius:18px; padding:26px 20px; color:#f3f4f6; text-align:center;
          font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        ">
          <div style="font-size:15px; font-weight:600; margin-bottom:6px;">토큰 및 실시간 환율 계산 중...</div>
          <div style="font-size:12px; color:#9ca3af;">잠시만 기다려 주세요</div>
        </div>
      `;
      document.documentElement.appendChild(modal);
      return;
    }

    const flexOn = isFlexMode();
    const usdCost = calculateUsdCost(data.model, data.promptTokens, data.completionTokens, flexOn);
    const rate = fxInfo?.rate || DEFAULT_USD_TO_KRW;
    const isLiveFx = Boolean(fxInfo?.isLive);
    const krwValue = Math.round(usdCost * rate);
    const usdFormatted = `$${usdCost.toFixed(5)}`;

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
          <div style="display:flex; align-items:center; gap:8px;">
            <button id="spindle-flex-toggle" type="button" style="
              background:${flexOn ? "rgba(139, 92, 246, 0.25)" : "#262433"};
              border:1px solid ${flexOn ? "#8b5cf6" : "#374151"};
              border-radius:8px;
              color:${flexOn ? "#c4b5fd" : "#9ca3af"};
              font-size:11px; font-weight:600; padding:4px 8px; cursor:pointer;
            ">${flexOn ? "Flex 50% 할인" : "정가 기준"}</button>
            <button id="spindle-receipt-close" type="button" style="
              background:transparent; border:none; color:#9ca3af; font-size:20px; cursor:pointer; padding:4px 8px;
            ">✕</button>
          </div>
        </div>

        <div style="display:flex; flex-direction:column; gap:13px; font-size:14px;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <span style="color:#9ca3af;">모델</span>
            <span style="font-weight:600; color:#e5e7eb; max-width:210px; text-align:right; word-break:break-all;">
              ${data.model}
            </span>
          </div>

          <div style="display:flex; justify-content:space-between; align-items:center;">
            <span style="color:#9ca3af;">입력 토큰</span>
            <span style="font-weight:600; color:#ffffff;">
              ${data.promptTokens.toLocaleString()} 토큰
            </span>
          </div>

          <div style="display:flex; justify-content:space-between; align-items:center;">
            <span style="color:#9ca3af;">출력 토큰</span>
            <span style="font-weight:600; color:#ffffff;">
              ${data.completionTokens.toLocaleString()} 토큰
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
          ${flexOn ? "OpenRouter Flex(50%) 단가" : "OpenRouter 정가"} · ${isLiveFx ? "실시간 환율" : "기본 환율"} 1$ = ${rate.toLocaleString(undefined, { maximumFractionDigits: 1 })}원
        </div>
      </div>
    `;

    document.documentElement.appendChild(modal);

    const closeBtn = modal.querySelector("#spindle-receipt-close");
    const flexBtn = modal.querySelector("#spindle-flex-toggle");

    const blockEvent = (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };

    flexBtn.addEventListener("click", (e) => {
      blockEvent(e);
      setFlexMode(!flexOn);
      openReceiptModal(data, "READY", fxInfo);
    });

    ["pointerdown", "touchstart", "touchend", "click"].forEach((evtName) => {
      closeBtn.addEventListener(evtName, (e) => {
        blockEvent(e);
        if (Date.now() - openedAt < 300) return;
        if (evtName === "click" || evtName === "touchend") {
          safeCloseModal(modal);
        }
      });
    });

    modal.addEventListener("click", (e) => {
      if (Date.now() - openedAt < 300) {
        blockEvent(e);
        return;
      }
      if (e.target === modal) {
        blockEvent(e);
        safeCloseModal(modal);
      }
    });
  }

  // 오직 개별 채팅 메시지 카드의 액션 바에만 매칭되는 컨테이너 탐색
  function findSingleMessageCard(bar) {
    // 1. 상단 헤더, 내비게이션, 모달/드로어, 팝업 메뉴 배제
    if (bar.closest("header, nav, [role='dialog'], [role='menu'], [aria-modal='true']")) {
      return null;
    }

    // 2. 화면 맨 위(상단 헤더 영역, y < 56px)에 고정된 바 배제
    const barRect = bar.getBoundingClientRect();
    if (barRect.width === 0 || barRect.height === 0 || barRect.top < 54) {
      return null;
    }

    // 3. 입력창(textarea)이 포함된 하단 입력 박스 영역 배제
    let checkEl = bar.parentElement;
    for (let i = 0; i < 4 && checkEl; i++) {
      if (checkEl.querySelector("textarea")) return null;
      checkEl = checkEl.parentElement;
    }

    // 4. 바의 직계 자식이 모두 텍스트 없는 SVG 아이콘 버튼(5~8개)이어야 함
    const children = Array.from(bar.children);
    if (children.length < 5 || children.length > 8) return null;
    if (!children.every((el) => el.tagName === "BUTTON")) return null;
    if (!children.every((btn) => Boolean(btn.querySelector("svg")) && (btn.textContent || "").trim().length === 0)) {
      return null;
    }

    // 5. 바를 감싼 2~4단계 상위 부모 중 '단 1개의 메시지 본문(<p> 또는 .prose)'을 가진 단일 메시지 카드 탐색
    let card = bar.parentElement;
    for (let depth = 0; depth < 4 && card && card !== document.body; depth++) {
      const paragraphs = card.querySelectorAll("p, .prose");
      const iconBars = Array.from(card.querySelectorAll("div")).filter((d) => {
        const btns = Array.from(d.children).filter((c) => c.tagName === "BUTTON");
        return btns.length >= 5 && btns.length <= 8 && btns.every((b) => b.querySelector("svg") && !(b.textContent || "").trim());
      });

      // 단일 메시지 카드라면 본문(<p>/.prose)이 1개 이상 있고, 아이콘 액션 바는 정확히 1개만 존재함
      if (paragraphs.length >= 1 && iconBars.length === 1) {
        return card;
      }
      card = card.parentElement;
    }

    return null;
  }

  function injectReceiptButtons() {
    const candidates = document.querySelectorAll("div");
    for (const bar of candidates) {
      if (bar.querySelector('.spindle-receipt-btn, button[title="청구 내역(영수증)"]')) continue;

      const msgCard = findSingleMessageCard(bar);
      if (!msgCard) continue;

      const buttons = Array.from(bar.children).filter((el) => el.tagName === "BUTTON");
      const statsBtn = buttons[buttons.length - 2];
      const trashBtn = buttons[buttons.length - 1];
      if (!statsBtn || !trashBtn) continue;

      const receiptBtn = document.createElement("button");
      receiptBtn.type = "button";
      receiptBtn.className = `${statsBtn.className} spindle-receipt-btn`;
      receiptBtn.title = "청구 내역(영수증)";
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

        openReceiptModal(null, "LOADING");
        const [data, fxInfo] = await Promise.all([
          readMessageData(statsBtn, msgCard),
          getLiveUsdToKrw()
        ]);
        openReceiptModal(data, "READY", fxInfo);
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

  const cleanup = () => {
    observer.disconnect();
    clearTimeout(timer);
    purgeAllReceiptButtons();
    document.getElementById("spindle-receipt-modal")?.remove();
  };

  window.__spindleReceiptCleanup = cleanup;
  if (typeof ctx?.onTeardown === "function") {
    ctx.onTeardown(cleanup);
  }
}
