"use strict";

const statusDot = document.getElementById("status-dot");
const statusText = document.getElementById("status-text");
const tabTitleEl = document.getElementById("tab-title");
const tabHostEl = document.getElementById("tab-host");
const sniffBadgeEl = document.getElementById("sniff-badge");
const optCookies = document.getElementById("opt-cookies");
const optAutosync = document.getElementById("opt-autosync");
const autosyncLabel = document.getElementById("autosync-label");
const btnIntab = document.getElementById("btn-intab");
const btnReplace = document.getElementById("btn-replace");
const btnAppend = document.getElementById("btn-append");
const btnSniff = document.getElementById("btn-sniff");
const btnSave = document.getElementById("btn-save");
const btnClear = document.getElementById("btn-clear");
const inpPort = document.getElementById("inp-port");
const inpToken = document.getElementById("inp-token");
const inpTgToken = document.getElementById("inp-tg-token");
const inpTgChat = document.getElementById("inp-tg-chat");
const optTgAuto = document.getElementById("opt-tg-auto");
const btnTgSave = document.getElementById("btn-tg-save");
const btnTgTest = document.getElementById("btn-tg-test");
const feedbackEl = document.getElementById("feedback");
const modeButtons = Array.from(document.querySelectorAll(".mode-btn"));

let currentMode = "auto";
let currentHost = "";
let currentSettings = {
  port: 47821,
  token: "",
  sendCookies: true,
  preferredMode: "auto",
  autoSyncDomains: [],
  telegramToken: "",
  telegramChatId: "",
  telegramAutoOnLike: false,
};

function showFeedback(message, isError = false) {
  feedbackEl.textContent = message;
  feedbackEl.className = `feedback ${isError ? "err" : "ok"}`;
}

function setModeUI(mode) {
  currentMode = mode || "auto";
  for (const btn of modeButtons) {
    btn.classList.toggle("is-active", btn.dataset.mode === currentMode);
  }
}

function sendMsg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(resp || { ok: false, error: "Tidak ada respons dari background worker" });
      }
    });
  });
}

async function saveSettings(partial = {}) {
  const merged = {
    ...currentSettings,
    port: Number(inpPort.value) || 47821,
    token: inpToken.value.trim(),
    sendCookies: optCookies.checked,
    preferredMode: currentMode,
    telegramToken: inpTgToken ? inpTgToken.value.trim() : currentSettings.telegramToken,
    telegramChatId: inpTgChat ? inpTgChat.value.trim() : currentSettings.telegramChatId,
    telegramAutoOnLike: optTgAuto ? optTgAuto.checked : currentSettings.telegramAutoOnLike,
    ...partial,
  };
  const resp = await sendMsg({ type: "save_settings", settings: merged });
  if (resp.ok) {
    currentSettings = resp.settings;
  }
  return resp;
}

async function refreshState() {
  const resp = await sendMsg({ type: "get_state" });
  if (!resp.ok) {
    showFeedback(resp.error || "Gagal memuat status", true);
    return;
  }

  currentSettings = resp.settings;
  inpPort.value = String(currentSettings.port || 47821);
  inpToken.value = currentSettings.token || "";
  optCookies.checked = currentSettings.sendCookies !== false;
  if (inpTgToken) inpTgToken.value = currentSettings.telegramToken || "";
  if (inpTgChat) inpTgChat.value = currentSettings.telegramChatId || "";
  if (optTgAuto) optTgAuto.checked = Boolean(currentSettings.telegramAutoOnLike);
  setModeUI(currentSettings.preferredMode || "auto");

  if (resp.tab) {
    tabTitleEl.textContent = resp.tab.title || "(tanpa judul)";
    try {
      const u = new URL(resp.tab.url);
      currentHost = u.hostname;
      tabHostEl.textContent = resp.tab.url;
      autosyncLabel.textContent = `Auto-sync ${currentHost}`;
      optAutosync.checked = currentSettings.autoSyncDomains.includes(currentHost);
    } catch {
      currentHost = "";
      tabHostEl.textContent = resp.tab.url || "-";
      optAutosync.disabled = true;
    }
  }

  const sniffed = Number(resp.sniffedCount || 0);
  if (sniffed > 0) {
    sniffBadgeEl.textContent = `${sniffed} stream .mp4/.m3u8/.webm tertangkap`;
    sniffBadgeEl.classList.remove("hidden");
    btnSniff.disabled = false;
  } else {
    sniffBadgeEl.classList.add("hidden");
    btnSniff.disabled = true;
  }

  const status = resp.status || {};
  if (status.reachable) {
    statusDot.className = "dot online";
    if (status.auth_required && status.authenticated === false) {
      statusText.className = "badge offline";
      statusText.textContent = "Token diperlukan";
    } else {
      statusText.className = "badge online";
      statusText.textContent = `Terhubung :${status.port}`;
    }
  } else {
    statusDot.className = "dot offline";
    statusText.className = "badge offline";
    statusText.textContent = `Offline :${status.port || 47821}`;
  }
}

async function handleSend(pushMode) {
  btnReplace.disabled = true;
  btnAppend.disabled = true;
  try {
    await saveSettings();
    const resp = await sendMsg({
      type: "capture_and_send",
      options: {
        mode: currentMode,
        pushMode,
        includeCookies: optCookies.checked,
      },
    });
    if (!resp.ok) {
      showFeedback(resp.error || "Gagal mengirim konten", true);
      return;
    }
    const r = resp.result || {};
    const st = r.stats;
    const detail = st
      ? `${st.videos} video, ${st.galleries} galeri${st.totalArticles > st.kept ? ` dari ${st.totalArticles} card` : ""}`
      : r.adapter || "auto";
    const pageInfo = r.page ? ` · Hal ${r.page}${r.has_next ? " → lanjut terdeteksi" : ""}` : "";
    showFeedback(
      `Terkirim ${r.received ?? 0} item (${detail}${pageInfo}). Total di ScrollFp: ${r.total_items ?? "?"}.`,
    );
    await refreshState();
  } finally {
    btnReplace.disabled = false;
    btnAppend.disabled = false;
  }
}

modeButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    setModeUI(btn.dataset.mode || "auto");
    void saveSettings({ preferredMode: currentMode });
  });
});

optCookies.addEventListener("change", () => {
  void saveSettings({ sendCookies: optCookies.checked });
});

optAutosync.addEventListener("change", () => {
  if (!currentHost) return;
  const set = new Set(currentSettings.autoSyncDomains || []);
  if (optAutosync.checked) set.add(currentHost);
  else set.delete(currentHost);
  void saveSettings({ autoSyncDomains: Array.from(set) });
});

btnIntab.addEventListener("click", async () => {
  btnIntab.disabled = true;
  try {
    await saveSettings();
    const resp = await sendMsg({
      type: "open_intab_feed",
      options: { mode: currentMode },
    });
    if (!resp.ok) {
      showFeedback(resp.error || "Gagal membuka Mode Feed di tab ini", true);
      return;
    }
    const r = resp.result || {};
    showFeedback(`Mode Feed aktif (${r.count ?? 0} item · Hal ${r.page ?? 1}). Tekan Esc untuk menutup.`);
    window.close();
  } finally {
    btnIntab.disabled = false;
  }
});

btnReplace.addEventListener("click", () => void handleSend("replace"));
btnAppend.addEventListener("click", () => void handleSend("append"));

btnSniff.addEventListener("click", async () => {
  btnSniff.disabled = true;
  try {
    const resp = await sendMsg({
      type: "send_sniffed_only",
      pushMode: "append",
      includeCookies: optCookies.checked,
    });
    if (!resp.ok) {
      showFeedback(resp.error || "Gagal mengirim stream", true);
      return;
    }
    showFeedback(`Terkirim ${resp.result?.received ?? 0} stream tertangkap.`);
    await refreshState();
  } finally {
    btnSniff.disabled = false;
  }
});

btnSave.addEventListener("click", async () => {
  const resp = await saveSettings();
  if (resp.ok) {
    showFeedback("Pengaturan disimpan.");
    await refreshState();
  } else {
    showFeedback(resp.error || "Gagal menyimpan pengaturan", true);
  }
});

btnClear.addEventListener("click", async () => {
  const resp = await sendMsg({ type: "clear_feed" });
  if (resp.ok) {
    showFeedback("Feed ScrollFp dikosongkan.");
    await refreshState();
  } else {
    showFeedback(resp.error || "Gagal mengosongkan feed", true);
  }
});

if (btnTgSave) {
  btnTgSave.addEventListener("click", async () => {
    const resp = await saveSettings();
    if (resp.ok) {
      showFeedback("Pengaturan Telegram disimpan.");
    } else {
      showFeedback(resp.error || "Gagal menyimpan Telegram", true);
    }
  });
}

if (optTgAuto) {
  optTgAuto.addEventListener("change", () => {
    void saveSettings({ telegramAutoOnLike: optTgAuto.checked });
  });
}

if (btnTgTest) {
  btnTgTest.addEventListener("click", async () => {
    btnTgTest.disabled = true;
    try {
      await saveSettings();
      const resp = await sendMsg({
        type: "test_telegram",
        settings: {
          telegramToken: inpTgToken.value.trim(),
          telegramChatId: inpTgChat.value.trim(),
        },
      });
      if (resp.ok) {
        showFeedback("Pesan tes berhasil terkirim ke Telegram ✅");
      } else {
        showFeedback(resp.error || "Gagal mengirim ke Telegram", true);
      }
    } finally {
      btnTgTest.disabled = false;
    }
  });
}

void refreshState();
