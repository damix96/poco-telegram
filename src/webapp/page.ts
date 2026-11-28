export function renderWebAppHtml(): string {
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
  <title>POCO F1 Live Camera</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <style>
    :root {
      --bg: #0e1218;
      --card: #171d27;
      --border: #2a3446;
      --text: #eef2f7;
      --muted: #93a3b8;
      --accent: #38bdf8;
      --green: #22c55e;
      --red: #ef4444;
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    body {
      margin: 0;
      padding: 12px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .tabs {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 8px;
    }
    .tab {
      background: var(--card);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 6px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .tab.active {
      background: rgba(56, 189, 248, 0.16);
      border-color: var(--accent);
      color: var(--text);
    }
    .stage {
      position: relative;
      background: #05070a;
      border: 1px solid var(--border);
      border-radius: 14px;
      overflow: hidden;
      min-height: 260px;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .stage img {
      max-width: 100%;
      max-height: 62vh;
      object-fit: contain;
      display: none;
      transition: transform 0.2s ease;
    }
    .status {
      color: var(--muted);
      font-size: 14px;
      text-align: center;
      padding: 20px;
    }
    .badge {
      position: absolute;
      top: 10px;
      left: 10px;
      background: rgba(0, 0, 0, 0.65);
      border: 1px solid rgba(255,255,255,0.12);
      border-radius: 999px;
      padding: 4px 10px;
      font-size: 12px;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--muted);
    }
    .dot.live { background: var(--green); box-shadow: 0 0 8px var(--green); }
    .controls {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 8px;
    }
    .btn {
      background: var(--card);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 10px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn:active { opacity: 0.75; }
    .btn.active { border-color: var(--accent); background: rgba(56, 189, 248, 0.16); }
    .btn.primary { background: rgba(34, 197, 94, 0.18); border-color: var(--green); }
    .btn.danger { background: rgba(239, 68, 68, 0.16); border-color: var(--red); }
    .toast {
      text-align: center;
      font-size: 13px;
      color: var(--accent);
      min-height: 18px;
    }
  </style>
</head>
<body>
  <div class="tabs">
    <button class="tab" data-mode="back">📷 Задняя</button>
    <button class="tab" data-mode="front">🤳 Фронталка</button>
    <button class="tab" data-mode="intercom">🚪 Домофон</button>
  </div>

  <div class="stage">
    <div class="badge"><span id="dot" class="dot"></span><span id="badgeText">Подключение...</span></div>
    <img id="video" alt="Live stream" />
    <div id="status" class="status">Авторизация через Telegram...</div>
  </div>

  <div id="camControls" class="controls">
    <button class="btn" id="btnRotate">🔄 Поворот (0°)</button>
    <button class="btn primary" id="btnSnap">📸 Кадр в чат</button>
    <button class="btn" id="btnToggle">⏹ Остановить</button>
    <button class="btn" id="btnReload">♻️ Переподключить</button>
  </div>

  <div id="intercomControls" class="controls" style="display:none;"></div>

  <div id="toast" class="toast"></div>

  <script>
    const tg = window.Telegram && window.Telegram.WebApp;
    if (tg) { tg.ready(); tg.expand(); }

    let token = null;
    let mode = "back";
    let icConfig = { cameras: [], doors: [], rejectAction: null, hasUnlockActiveService: false };
    let icConfigLoaded = false;
    let selectedCamId = null;
    let rotation = 0;
    let playing = true;
    let intercomTimer = null;

    const imgEl = document.getElementById("video");
    const statusEl = document.getElementById("status");
    const dotEl = document.getElementById("dot");
    const badgeEl = document.getElementById("badgeText");
    const toastEl = document.getElementById("toast");
    const camCtrls = document.getElementById("camControls");
    const icCtrls = document.getElementById("intercomControls");

    function showToast(msg) {
      toastEl.textContent = msg;
      setTimeout(() => { if (toastEl.textContent === msg) toastEl.textContent = ""; }, 3500);
    }

    function setLive(isLive, label) {
      dotEl.classList.toggle("live", isLive);
      badgeEl.textContent = label;
    }

    function stopStream() {
      if (intercomTimer) { clearInterval(intercomTimer); intercomTimer = null; }
      imgEl.src = "";
      imgEl.style.display = "none";
      setLive(false, "Остановлено");
    }

    async function callIntercomAction(actionId) {
      if (!token) return;
      showToast("Выполняю...");
      try {
        const res = await fetch(
          "/api/webapp/intercom-action?action=" + encodeURIComponent(actionId) + "&t=" + encodeURIComponent(token),
          { method: "POST" },
        );
        const data = await res.json();
        showToast(data.ok ? "✅ Выполнено!" : "⚠️ " + (data.error || "Ошибка"));
      } catch {
        showToast("⚠️ Ошибка сети");
      }
    }

    function renderIntercomControls() {
      icCtrls.innerHTML = "";

      for (const cam of icConfig.cameras || []) {
        const btn = document.createElement("button");
        btn.className = "btn" + (selectedCamId === cam.id ? " active" : "");
        btn.textContent = "📸 " + cam.name;
        btn.addEventListener("click", () => {
          selectedCamId = cam.id;
          renderIntercomControls();
          loadIntercomFrame();
        });
        icCtrls.appendChild(btn);
      }

      if (icConfig.hasUnlockActiveService) {
        const btn = document.createElement("button");
        btn.className = "btn primary";
        btn.textContent = "🔓 Открыть звонящего";
        btn.addEventListener("click", () => callIntercomAction("unlock_active"));
        icCtrls.appendChild(btn);
      }

      for (const door of icConfig.doors || []) {
        const btn = document.createElement("button");
        btn.className = "btn primary";
        btn.textContent = "🔓 " + door.name;
        btn.addEventListener("click", () => callIntercomAction(door.id));
        icCtrls.appendChild(btn);
      }

      if (icConfig.rejectAction) {
        const btn = document.createElement("button");
        btn.className = "btn danger";
        btn.textContent = "❌ Сбросить";
        btn.addEventListener("click", () => callIntercomAction("reject"));
        icCtrls.appendChild(btn);
      }

      const snapBtn = document.createElement("button");
      snapBtn.className = "btn";
      snapBtn.textContent = "🔄 Обновить кадр";
      snapBtn.addEventListener("click", () => loadIntercomFrame());
      icCtrls.appendChild(snapBtn);
    }

    async function ensureIntercomConfig(forceRefresh) {
      if (!token) return;
      if (icConfigLoaded && !forceRefresh) return;
      try {
        const url = "/api/webapp/intercom-config?t=" + encodeURIComponent(token) + (forceRefresh ? "&refresh=1" : "");
        const res = await fetch(url);
        if (res.ok) {
          const data = await res.json();
          if (data.ok && data.config) {
            icConfig = data.config;
            icConfigLoaded = true;
            if (!selectedCamId && icConfig.cameras && icConfig.cameras.length > 0) {
              selectedCamId = icConfig.cameras[0].id;
            }
          }
        }
      } catch {
        // ignore, render fallback controls
      }
      renderIntercomControls();
    }

    function getSelectedCameraLabel() {
      const found = (icConfig.cameras || []).find((c) => c.id === selectedCamId);
      return found ? found.name : "Домофон";
    }

    async function startCurrent() {
      if (!token) return;
      stopStream();
      playing = true;
      document.getElementById("btnToggle").textContent = "⏹ Остановить";

      if (mode === "intercom") {
        camCtrls.style.display = "none";
        icCtrls.style.display = "grid";
        await ensureIntercomConfig(false);
        loadIntercomFrame();
        intercomTimer = setInterval(loadIntercomFrame, 12000);
        return;
      }

      camCtrls.style.display = "grid";
      icCtrls.style.display = "none";
      statusEl.style.display = "block";
      statusEl.textContent = "Запускаю камеру (" + (mode === "front" ? "S5K3T1" : "IMX363") + ")...";
      setLive(false, "Запуск...");

      imgEl.onload = () => {
        statusEl.style.display = "none";
        imgEl.style.display = "block";
        setLive(true, mode === "front" ? "LIVE · Фронталка" : "LIVE · Задняя");
      };
      imgEl.onerror = () => {
        if (!playing) return;
        statusEl.style.display = "block";
        statusEl.textContent = "Поток остановлен или ошибка камеры";
        setLive(false, "Нет потока");
      };
      imgEl.src = "/api/webapp/stream?cam=" + mode + "&t=" + encodeURIComponent(token) + "&_=" + Date.now();
    }

    function loadIntercomFrame() {
      if (!token) return;
      if (!icConfig.cameras || icConfig.cameras.length === 0) {
        statusEl.style.display = "block";
        statusEl.textContent = "Камеры домофона не найдены в Home Assistant";
        setLive(false, "Нет камер");
        return;
      }
      const camLabel = getSelectedCameraLabel();
      statusEl.style.display = "block";
      statusEl.textContent = "Загружаю: " + camLabel + "...";
      setLive(false, camLabel + "...");
      imgEl.onload = () => {
        statusEl.style.display = "none";
        imgEl.style.display = "block";
        setLive(true, camLabel + " · " + new Date().toLocaleTimeString("ru-RU"));
      };
      imgEl.onerror = () => {
        statusEl.style.display = "block";
        statusEl.textContent = "Не удалось получить кадр (" + camLabel + ")";
        setLive(false, "Ошибка");
      };
      const camQuery = selectedCamId ? "cam=" + encodeURIComponent(selectedCamId) + "&" : "";
      imgEl.src = "/api/webapp/intercom.jpg?" + camQuery + "t=" + encodeURIComponent(token) + "&_=" + Date.now();
    }

    function selectMode(next) {
      mode = next;
      document.querySelectorAll(".tab").forEach((b) => {
        b.classList.toggle("active", b.dataset.mode === mode);
      });
      startCurrent();
    }

    document.querySelectorAll(".tab").forEach((btn) => {
      btn.addEventListener("click", () => selectMode(btn.dataset.mode));
    });

    document.getElementById("btnRotate").addEventListener("click", () => {
      rotation = (rotation + 90) % 360;
      imgEl.style.transform = "rotate(" + rotation + "deg)";
      document.getElementById("btnRotate").textContent = "🔄 Поворот (" + rotation + "°)";
    });

    document.getElementById("btnToggle").addEventListener("click", () => {
      if (playing) {
        playing = false;
        stopStream();
        statusEl.style.display = "block";
        statusEl.textContent = "Поток остановлен (камера выключена)";
        document.getElementById("btnToggle").textContent = "▶ Запустить";
      } else {
        startCurrent();
      }
    });

    document.getElementById("btnReload").addEventListener("click", () => startCurrent());

    document.getElementById("btnSnap").addEventListener("click", async () => {
      if (!token) return;
      showToast("Снимаю кадр в максимальном качестве...");
      stopStream();
      try {
        const res = await fetch("/api/webapp/snap?cam=" + mode + "&t=" + encodeURIComponent(token), { method: "POST" });
        const data = await res.json();
        showToast(data.ok ? "✅ Кадр отправлен в чат!" : "⚠️ " + (data.error || "Ошибка"));
      } catch (e) {
        showToast("⚠️ Ошибка сети");
      }
      startCurrent();
    });

    window.addEventListener("pagehide", stopStream);

    async function init() {
      const startParam = (tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) ||
        new URLSearchParams(location.search).get("cam") || "back";
      if (["back", "front", "intercom"].includes(startParam)) mode = startParam;

      const initData = (tg && tg.initData) || "";
      if (!initData) {
        statusEl.textContent = "Откройте эту страницу через Telegram-бота POCO Assist.";
        setLive(false, "Нет авторизации");
        return;
      }

      try {
        const res = await fetch("/api/webapp/auth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ initData }),
        });
        const data = await res.json();
        if (!res.ok || !data.token) {
          statusEl.textContent = "Доступ запрещён (" + (data.error || res.status) + ")";
          setLive(false, "403");
          return;
        }
        token = data.token;
        selectMode(mode);
      } catch (e) {
        statusEl.textContent = "Ошибка соединения с POCO F1";
        setLive(false, "Ошибка");
      }
    }

    init();
  </script>
</body>
</html>`;
}
