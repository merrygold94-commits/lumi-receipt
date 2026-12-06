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

  const DEFAULT_USD_TO_KRW = 1380;
  const FX_CACHE_STORAGE = "spindle_fx_usd_krw_v1";
  const FLEX_MODE_STORAGE = "spindle_receipt_flex_mode_v2";
  const USAGE_LOG_STORAGE = "spindle_receipt_usage_log_v1";

  // 최신 OpenRouter 기준 모델별 1M 토큰당 USD 단가
  const MODEL_PRICING = [
    { match: "gemini-4-argon", input: 4.0, output: 20.0 },
    { match: "gemini-4-carbon", input: 4.0, output: 20.0 },
    { match: "gemini-3.8-flash", input: 0.75, output: 3.75 },
    { match: "gemini-3.7-flash", input: 0.5, output: 3.0 },
    { match: "gemini-3-flash", input: 0.5, output: 3.0 },
    { match: "gemini-2.5-flash", input: 0.15, output: 0.6 },
    { match: "gemini-2.5-pro", input: 1.25, output: 10.0 },
    { match: "claude-3.7-sonnet", input: 3.0, output: 15.0 },
    { match: "claude-sonnet-4", input: 3.0, output: 15.0 },
    { match: "claude-opus-4", input: 15.0, output: 75.0 },
    { match: "gpt-4o-mini", input: 0.15, output: 0.6 },
    { match: "gpt-4o", input: 2.5, output: 10.0 },
    { match: "glm-5", input: 0.5, output: 2.0 },
    { match: "qwen3", input: 0.2, output: 0.8 },
    { match: "deepseek-r1", input: 0.55, output: 2.19 },
    { match: "deepseek-chat", input: 0.27, output: 1.1 },
    { match: "deepseek-v3", input: 0.27, output: 1.1 }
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

  // 1. 실제 API 응답(usage / model) 실시간 포착 및 저장
  function loadUsageLog() {
    try {
      const raw = JSON.parse(localStorage.getItem(USAGE_LOG_STORAGE) || "[]");
      return Array.isArray(raw) ? raw : [];
    } catch (_) {
      return [];
    }
  }

  function saveUsageEntry(entry) {
    if (!entry || (!entry.model && !entry.promptTokens && !entry.completionTokens)) return;
    try {
      const list = loadUsageLog();
      list.push({ ...entry, ts: Date.now() });
      localStorage.setItem(USAGE_LOG_STORAGE, JSON.stringify(list.slice(-30)));
    } catch (_) {}
  }

  function extractUsageFromPayload(obj) {
    if (!obj || typeof obj !== "object") return null;
    const model = obj.model || obj.model_id || obj.response?.model || "";
    const usage = obj.usage || obj.response?.usage || obj.x_groq?.usage || null;
    const snippet =
      obj.choices?.[0]?.message?.content ||
      obj.choices?.[0]?.delta?.content ||
      obj.content ||
      "";

    if (usage && (typeof usage.prompt_tokens === "number" || typeof usage.input_tokens === "number")) {
      return {
        model: String(model || "").trim(),
        promptTokens: usage.prompt_tokens ?? usage.input_tokens ?? 0,
        completionTokens: usage.completion_tokens ?? usage.output_tokens ?? 0,
        snippet: String(snippet || "").slice(0, 60)
      };
    }
    if (model && typeof model === "string" && model.includes("/")) {
      return {
        model: model.trim(),
        promptTokens: 0,
        completionTokens: 0,
        snippet: String(snippet || "").slice(0, 60)
      };
    }
    return null;
  }

  // fetch 가로채기 (SSE 스트리밍 및 일반 JSON 응답 모두 감시)
  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await origFetch.apply(this, args);
    try {
      const url = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
      if (/chat|completions|generate|openrouter|nanogpt|googleapis|loom|weaver/i.test(url)) {
        const clone = res.clone();
        const ct = clone.headers.get("content-type") || "";
        if (ct.includes("application/json")) {
          clone.json().then((json) => {
            const info = extractUsageFromPayload(json);
            if (info) saveUsageEntry(info);
          }).catch(() => {});
        } else if (ct.includes("text/event-stream") && clone.body) {
          const reader = clone.body.getReader();
          const decoder = new TextDecoder();
          let lastModel = "";
          let lastUsage = null;
          let accText = "";
          (async () => {
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = decoder.decode(value, { stream: true });
                for (const line of chunk.split("\n")) {
                  if (!line.startsWith("data:")) continue;
                  const payload = line.slice(5).trim();
                  if (!payload || payload === "[DONE]") continue;
                  try {
                    const parsed = JSON.parse(payload);
                    if (parsed.model) lastModel = parsed.model;
                    if (parsed.usage) lastUsage = parsed.usage;
                    const delta = parsed.choices?.[0]?.delta?.content;
                    if (delta) accText += delta;
                  } catch (_) {}
                }
              }
              if (lastModel || lastUsage) {
                saveUsageEntry({
                  model: lastModel,
                  promptTokens: lastUsage?.prompt_tokens ?? lastUsage?.input_tokens ?? 0,
                  completionTokens: lastUsage?.completion_tokens ?? lastUsage?.output_tokens ?? 0,
                  snippet: accText.trim().slice(0, 60)
                });
              }
            } catch (_) {}
          })();
        }
      }
    } catch (_) {}
    return res;
  };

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
    let price = { input: 0.75, output: 3.75 }; // 일반 Flash 계열 기본 기준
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

  // 화면 상단 헤더나 메타 정보에서 현재 선택된 모델명 스캔
  function detectModelFromDom(msgContainer) {
    const modelRegex = /(openrouter\s*\/\s*)?([a-z0-9_-]+\/[a-z0-9._-]+|gemini-[0-9.]+-[a-z0-9-]+|claude-[a-z0-9.-]+|gpt-[a-z0-9.-]+|deepseek-[a-z0-9.-]+|glm-[0-9.]+|qwen[0-9.-]+)/i;

    // 1) 메시지 메타 영역(토큰/모델 표기 줄) 확인
    if (msgContainer) {
      const m1 = (msgContainer.innerText || "").match(modelRegex);
      if (m1) return m1[0].replace(/^openrouter\s*\/\s*/i, "").trim();
    }

    // 2) 상단 헤더 영역 확인
    const topEls = Array.from(document.querySelectorAll("header, nav, div, span")).filter((el) => {
      if (el.children.length > 2) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.top >= 0 && r.top <= 65;
    });
    for (const el of topEls) {
      const m2 = (el.innerText || "").match(modelRegex);
      if (m2) return m2[0].replace(/^openrouter\s*\/\s*/i, "").trim();
    }

    // 3) 최근 포착된 API 로그에서 모델명 가져오기
    const logs = loadUsageLog();
    for (let i = logs.length - 1; i >= 0; i--) {
      if (logs[i].model) return logs[i].model;
    }

    return "";
  }

  async function waitForStatsPopup(existingNodes, timeoutMs = 1500) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const candidates = Array.from(
        document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-radix-popper-content-wrapper], [class*="modal" i], [class*="popover" i], [class*="drawer" i]')
      ).filter((el) => el.id !== "spindle-receipt-modal" && !existingNodes.has(el));

      for (const dlg of candidates) {
        const txt = (dlg.innerText || "").trim();
        if (txt.length > 10 && /토큰|token|Chat History|Lumiverse Prompts|Context|Prompt|입력/i.test(txt)) {
          return dlg;
        }
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    return null;
  }

  async function closeStatsPopup(popupEl) {
    try {
      if (popupEl) {
        const closeBtns = Array.from(popupEl.querySelectorAll("button")).filter((b) => {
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
  }

  async function readMessageData(statsBtn, msgContainer) {
    let cleanText = "";
    if (msgContainer) {
      const clone = msgContainer.cloneNode(true);
      clone.querySelectorAll("button, nav, style, script").forEach((el) => el.remove());
      cleanText = (clone.innerText || "").trim();
    }

    // 메시지 상단/하단에 직접 적힌 토큰 수(예: "2688t") 확인
    let inlineOutputTokens = 0;
    if (msgContainer) {
      const tBadge = (msgContainer.innerText || "").match(/\b(\d{2,6})t\b/);
      if (tBadge) {
        inlineOutputTokens = parseInt(tBadge[1], 10) || 0;
      }
    }

    // 1순위: 실제 네트워크 응답에서 포착된 정확한 usage 데이터 매칭
    const logs = loadUsageLog();
    const headSnippet = cleanText.replace(/\s+/g, " ").slice(0, 25);
    const matchedLog = [...logs].reverse().find((item) => {
      if (!item.promptTokens && !item.completionTokens) return false;
      if (!headSnippet || !item.snippet) return false;
      return cleanText.includes(item.snippet.slice(0, 15));
    });

    let detectedModel = matchedLog?.model || detectModelFromDom(msgContainer);
    let promptTokens = matchedLog?.promptTokens || 0;
    let completionTokens = matchedLog?.completionTokens || inlineOutputTokens || estimateOutputTokens(cleanText);
    let isExactApi = Boolean(matchedLog && matchedLog.promptTokens > 0);

    // 2순위: API 로그가 없는 과거 메시지는 루미버스 통계 팝업을 열어 실제 입력 토큰 읽기
    if (!isExactApi && statsBtn) {
      const existingNodes = new Set(
        document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-radix-popper-content-wrapper], [class*="modal" i], [class*="popover" i], [class*="drawer" i]')
      );

      const hideStyle = document.createElement("style");
      hideStyle.id = "spindle-temp-hide-stats";
      hideStyle.textContent = `[role="dialog"]:not(#spindle-receipt-modal), [aria-modal="true"]:not(#spindle-receipt-modal), [data-radix-popper-content-wrapper] { opacity: 0 !important; pointer-events: none !important; }`;
      document.head.appendChild(hideStyle);

      try {
        statsBtn.click();
        const popupEl = await waitForStatsPopup(existingNodes, 1500);
        const modalText = popupEl ? (popupEl.innerText || "") : "";

        if (modalText) {
          const modelRegex = /(openrouter\s*\/\s*)?([a-z0-9_-]+\/[a-z0-9._-]+|gemini-[0-9.]+-[a-z0-9-]+|claude-[a-z0-9.-]+|gpt-[a-z0-9.-]+|deepseek-[a-z0-9.-]+|glm-[0-9.]+|qwen[0-9.-]+)/i;
          const mMatch = modalText.match(/openrouter\s*\/\s*([^\s\n]+)/i) || modalText.match(modelRegex);
          if (mMatch) {
            detectedModel = (mMatch[1] && mMatch[0].toLowerCase().includes("openrouter") ? mMatch[1] : mMatch[0]).trim();
          }

          const totalMatch = modalText.match(/([\d,]+)\s*(?:토큰|tokens?)\s*\/\s*[\d,]+/i);
          if (totalMatch) {
            promptTokens = parseInt(totalMatch[1].replace(/,/g, ""), 10) || 0;
          } else {
            const histMatch = modalText.match(/Chat History[^\d]*([\d,]+)/i);
            const sysMatch = modalText.match(/Lumiverse Prompts[^\d]*([\d,]+)/i);
            const extMatch = modalText.match(/Extensions[^\d]*([\d,]+)/i);
            const sum =
              (histMatch ? parseInt(histMatch[1].replace(/,/g, ""), 10) : 0) +
              (sysMatch ? parseInt(sysMatch[1].replace(/,/g, ""), 10) : 0) +
              (extMatch ? parseInt(extMatch[1].replace(/,/g, ""), 10) : 0);
            if (sum > 0) promptTokens = sum;
          }
        }

        await closeStatsPopup(popupEl);
      } catch (_) {}

      hideStyle.remove();
    }

    // 3순위: 그래도 입력 토큰을 못 읽었으면 현재 채팅방 누적 글자 수로 역산 추정
    if (promptTokens <= 0) {
      const allMsgs = Array.from(document.querySelectorAll("article, [data-message-id], [class*='message' i]"));
      let historyChars = 0;
      for (const m of allMsgs) {
        historyChars += (m.innerText || "").length;
        if (msgContainer && m.contains(msgContainer)) break;
      }
      promptTokens = Math.max(1200, Math.round(historyChars * 0.62) + 2500);
    }

    if (!detectedModel) {
      detectedModel = "모델 확인 불가 (기본 단가 적용)";
    }

    return {
      model: detectedModel,
      promptTokens,
      completionTokens,
      isExactApi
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
          <div style="display:flex; align-items:center; gap:6px;">
            <span style="font-size:17px; font-weight:700; color:#ffffff;">청구 내역</span>
            <span style="
              font-size:10px; font-weight:700; padding:2px 6px; border-radius:5px;
              background:${data.isExactApi ? "rgba(52, 211, 153, 0.18)" : "rgba(251, 191, 36, 0.18)"};
              color:${data.isExactApi ? "#34d399" : "#fbbf24"};
            ">${data.isExactApi ? "API 실측" : "화면 계산"}</span>
          </div>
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

  function injectReceiptButtons() {
    const toolbars = document.querySelectorAll("div, nav");
    for (const bar of toolbars) {
      if (bar.querySelector('.spindle-receipt-btn, button[title="청구 내역(영수증)"]')) continue;

      const buttons = Array.from(bar.children).filter((el) => el.tagName === "BUTTON");
      if (buttons.length < 5 || buttons.length > 11) continue;
      if (!buttons.every((btn) => Boolean(btn.querySelector("svg")))) continue;
      if (buttons.some((btn) => (btn.textContent || "").trim().length > 0)) continue;

      const rect = bar.getBoundingClientRect();
      if (rect.width > 0 && rect.top >= 0 && rect.top < 54) continue;
      if (bar.closest("header")) continue;
      if (bar.parentElement?.querySelector("textarea") || bar.parentElement?.parentElement?.querySelector("textarea")) continue;

      const dlg = bar.closest("[role='dialog'], [aria-modal='true']");
      if (dlg && /요약|Loom summary|설정|테마|확장/.test(dlg.innerText || "")) continue;

      // 통계 버튼은 휴지통 바로 왼쪽(buttons.length - 2) 또는 aria-label/title로 탐색
      const statsBtn =
        buttons.find((b) => /통계|토큰|token|stat|chart|info/i.test(`${b.title} ${b.getAttribute("aria-label") || ""}`)) ||
        buttons[buttons.length - 2];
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

        const msgContainer =
          bar.closest("[class*='message' i], [data-message-id], article, li") ||
          bar.parentElement?.parentElement;

        openReceiptModal(null, "LOADING");
        const [data, fxInfo] = await Promise.all([
          readMessageData(statsBtn, msgContainer),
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
  const intervalId = setInterval(injectReceiptButtons, 1200);
  observer.observe(document.body, { childList: true, subtree: true });

  const cleanup = () => {
    observer.disconnect();
    clearTimeout(timer);
    clearInterval(intervalId);
    window.fetch = origFetch;
    purgeAllReceiptButtons();
    document.getElementById("spindle-receipt-modal")?.remove();
  };

  window.__spindleReceiptCleanup = cleanup;
  if (typeof ctx?.onTeardown === "function") {
    ctx.onTeardown(cleanup);
  }
}
