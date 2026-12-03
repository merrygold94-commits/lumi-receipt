export function setup(ctx) {
  // 기본 원/달러 환율 (원하는 환율로 수정 가능)
  const USD_TO_KRW = 1400;

  // 스트리밍 중 cost 미포함 시 fallback 단가 (1M 토큰당 USD 기준)
  const FALLBACK_PRICING = {
    "gemini-4-argon": { input: 4.0, cached: 0.2, output: 20.0 },
    "gemini-3-flash": { input: 0.5, cached: 0.05, output: 3.0 },
    "gemini-3.7-flash": { input: 0.5, cached: 0.05, output: 3.0 }
  };

  // 메시지 텍스트 해시 또는 순서 기반 영수증 저장소 (localStorage 영구 보관)
  const STORAGE_KEY = "spindle_chat_receipts_v1";
  let receiptStore = {};
  try {
    receiptStore = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
  } catch (_) {
    receiptStore = {};
  }

  function saveStore() {
    try {
      const keys = Object.keys(receiptStore);
      if (keys.length > 300) {
        keys.slice(0, keys.length - 300).forEach((k) => delete receiptStore[k]);
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(receiptStore));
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

  function calculateFallbackCost(model, promptTokens, cachedTokens, completionTokens) {
    const lower = (model || "").toLowerCase();
    let rate = { input: 4.0, cached: 0.2, output: 20.0 };
    for (const [key, val] of Object.entries(FALLBACK_PRICING)) {
      if (lower.includes(key)) {
        rate = val;
        break;
      }
    }
    const uncachedInput = Math.max(0, promptTokens - cachedTokens);
    const inputCost = (uncachedInput / 1_000_000) * rate.input;
    const cacheCost = (cachedTokens / 1_000_000) * rate.cached;
    const outputCost = (completionTokens / 1_000_000) * rate.output;
    return inputCost + cacheCost + outputCost;
  }

  // OpenRouter API 응답 가로채기 (실제 usage 및 cost 추출)
  const originalFetch = window.fetch;
  if (!window.__spindleReceiptFetchHooked) {
    window.__spindleReceiptFetchHooked = true;

    window.fetch = async function (...args) {
      const response = await originalFetch.apply(this, args);
      try {
        const url = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
        if (!url.includes("openrouter") && !url.includes("chat/completions")) {
          return response;
        }

        const reqInit = args[1] || {};
        let reqModel = "";
        if (typeof reqInit.body === "string") {
          try {
            const parsedReq = JSON.parse(reqInit.body);
            reqModel = parsedReq.model || "";
          } catch (_) {}
        }

        const cloned = response.clone();
        const contentType = cloned.headers.get("content-type") || "";

        if (contentType.includes("text/event-stream") && cloned.body) {
          const reader = cloned.body.getReader();
          const decoder = new TextDecoder("utf-8");
          let accumulatedText = "";
          let lastUsage = null;
          let finalModel = reqModel;
          let genId = "";

          (async () => {
            let buffer = "";
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() || "";

              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("data:") || trimmed === "data: [DONE]") continue;
                try {
                  const json = JSON.parse(trimmed.slice(5).trim());
                  if (json.id) genId = json.id;
                  if (json.model) finalModel = json.model;
                  const delta = json.choices?.[0]?.delta?.content;
                  if (delta) accumulatedText += delta;
                  if (json.usage) lastUsage = json.usage;
                } catch (_) {}
              }
            }

            if (accumulatedText && lastUsage) {
              const promptTokens = lastUsage.prompt_tokens || 0;
              const completionTokens = lastUsage.completion_tokens || 0;
              const cachedTokens =
                lastUsage.prompt_tokens_details?.cached_tokens ||
                lastUsage.cached_tokens ||
                0;
              const reasoningTokens =
                lastUsage.completion_tokens_details?.reasoning_tokens || 0;

              let usdCost =
                typeof lastUsage.cost === "number"
                  ? lastUsage.cost
                  : calculateFallbackCost(
                      finalModel,
                      promptTokens,
                      cachedTokens,
                      completionTokens
                    );

              const key = makeContentKey(accumulatedText);
              receiptStore[key] = {
                model: finalModel || "Unknown Model",
                promptTokens,
                cachedTokens,
                completionTokens,
                reasoningTokens,
                usdCost,
                isExact: typeof lastUsage.cost === "number",
                genId,
                timestamp: Date.now()
              };
              saveStore();
            }
          })();
        } else if (contentType.includes("application/json")) {
          cloned.json().then((json) => {
            const text = json.choices?.[0]?.message?.content || "";
            if (text && json.usage) {
              const promptTokens = json.usage.prompt_tokens || 0;
              const completionTokens = json.usage.completion_tokens || 0;
              const cachedTokens =
                json.usage.prompt_tokens_details?.cached_tokens || 0;
              const reasoningTokens =
                json.usage.completion_tokens_details?.reasoning_tokens || 0;
              const finalModel = json.model || reqModel;
              const usdCost =
                typeof json.usage.cost === "number"
                  ? json.usage.cost
                  : calculateFallbackCost(
                      finalModel,
                      promptTokens,
                      cachedTokens,
                      completionTokens
                    );

              receiptStore[makeContentKey(text)] = {
                model: finalModel || "Unknown Model",
                promptTokens,
                cachedTokens,
                completionTokens,
                reasoningTokens,
                usdCost,
                isExact: typeof json.usage.cost === "number",
                timestamp: Date.now()
              };
              saveStore();
            }
          }).catch(() => {});
        }
      } catch (_) {}
      return response;
    };
  }

  // 영수증 팝업 모달 표시
  function openReceiptModal(data) {
    const existing = document.getElementById("spindle-receipt-modal");
    if (existing) existing.remove();

    const krwValue = Math.round(data.usdCost * USD_TO_KRW);
    const usdFormatted =
      data.usdCost < 0.0001
        ? `$${data.usdCost.toFixed(6)}`
        : `$${data.usdCost.toFixed(4)}`;

    const cacheTag =
      data.cachedTokens > 0
        ? ` <span style="color:#34d399;font-size:12px;">(캐시 ${data.cachedTokens.toLocaleString()})</span>`
        : "";
    const reasonTag =
      data.reasoningTokens > 0
        ? ` <span style="color:#a78bfa;font-size:12px;">(추론 ${data.reasoningTokens.toLocaleString()})</span>`
        : "";

    const modal = document.createElement("div");
    modal.id = "spindle-receipt-modal";
    modal.setAttribute(
      "style",
      [
        "position: fixed !important",
        "inset: 0 !important",
        "width: 100vw !important",
        "height: 100vh !important",
        "background: rgba(10, 10, 14, 0.78) !important",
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

    modal.innerHTML = `
      <div style="
        width: 100%;
        max-width: 340px;
        background: #1b1a22;
        border: 1px solid rgba(255, 255, 255, 0.1);
        border-radius: 18px;
        padding: 22px 20px;
        color: #f3f4f6;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        box-shadow: 0 24px 48px rgba(0, 0, 0, 0.65);
      ">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:18px;">
          <span style="font-size:17px; font-weight:700; color:#ffffff;">청구 내역</span>
          <button id="spindle-receipt-close" type="button" style="
            background:transparent; border:none; color:#9ca3af; font-size:20px; cursor:pointer; padding:2px 6px;
          ">✕</button>
        </div>

        <div style="display:flex; flex-direction:column; gap:13px; font-size:14px;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <span style="color:#9ca3af;">모델</span>
            <span style="font-weight:600; color:#e5e7eb; max-width:200px; text-align:right; word-break:break-all;">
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
            background:#25232e;
            border-radius:12px;
            padding:12px 14px;
            display:flex;
            justify-content:space-between;
            align-items:center;
            margin-top:2px;
          ">
            <span style="color:#d1d5db; font-weight:600;">원화 환산</span>
            <span style="font-size:17px; font-weight:700; color:#ffffff;">
              약 ${krwValue.toLocaleString()}원
            </span>
          </div>
        </div>

        <div style="margin-top:12px; text-align:right; font-size:11px; color:#6b7280;">
          ${data.isExact ? "OpenRouter 실제 청구 기준" : "단가 및 글자 수 추정 기준"} · 1$ = ${USD_TO_KRW.toLocaleString()}원
        </div>
      </div>
    `;

    document.documentElement.appendChild(modal);

    const close = () => modal.remove();
    modal.querySelector("#spindle-receipt-close").addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      close();
    });
    modal.addEventListener("pointerdown", (e) => {
      if (e.target === modal) close();
    });
  }

  // 각 메시지 액션 바의 통계 아이콘 오른쪽(휴지통 왼쪽)에 영수증 버튼 삽입
  function injectReceiptButtons() {
    // 툴바 내 버튼들 탐색
    const toolbars = document.querySelectorAll("div, nav");
    for (const bar of toolbars) {
      if (bar.dataset.spindleReceiptBar === "1") continue;

      const buttons = Array.from(bar.children).filter((el) => el.tagName === "BUTTON");
      // 첫 번째 캡처처럼 복사/수정/숨김/고정/분기/통계/휴지통 등 아이콘 버튼이 5~8개 모인 바 찾기
      if (buttons.length < 5 || buttons.length > 9) continue;

      const allHaveSvg = buttons.every((btn) => btn.querySelector("svg"));
      if (!allHaveSvg) continue;

      // 뒤에서 두 번째(통계 아이콘)와 마지막(휴지통 아이콘) 사이 위치 확인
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

      receiptBtn.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();

        // 해당 메시지 블록 본문 텍스트 추출
        const msgContainer =
          bar.closest("[class*='message' i], [data-message-id], article, li") ||
          bar.parentElement?.parentElement;
        const rawText = (msgContainer?.innerText || "").trim();
        const key = makeContentKey(rawText);

        let data = receiptStore[key];

        // 기록이 없는 이전 메시지인 경우 텍스트 길이 기반 추정치 생성
        if (!data) {
          const estOutput = Math.max(100, Math.round(rawText.length * 0.75));
          const estInput = 25000;
          const fallbackModel = "google/gemini-4-argon";
          data = {
            model: fallbackModel,
            promptTokens: estInput,
            cachedTokens: 0,
            completionTokens: estOutput,
            reasoningTokens: 0,
            usdCost: calculateFallbackCost(fallbackModel, estInput, 0, estOutput),
            isExact: false
          };
        }

        openReceiptModal(data);
      });

      // 통계 아이콘 오른쪽(휴지통 바로 앞)에 삽입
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
