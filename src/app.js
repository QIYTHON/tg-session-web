import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions";
import { Logger } from "telegram/extensions";

// عناوين IPv4 الرسمية لسيرفرات تيليجرام الإنتاجية (متوافقة 100% مع Telethon StringSession v1)
const DC_IPV4_MAP = {
  1: "149.154.175.53",
  2: "149.154.167.51",
  3: "149.154.175.100",
  4: "149.154.167.91",
  5: "91.108.56.130",
};

const DEVICE_PROFILES = {
  s23: { deviceModel: "Samsung Galaxy S23", systemVersion: "Android 13", appVersion: "10.14.5" },
  pixel8: { deviceModel: "Google Pixel 8", systemVersion: "Android 14", appVersion: "11.1.0" },
  redmi12: { deviceModel: "Xiaomi Redmi Note 12", systemVersion: "Android 13", appVersion: "10.12.0" },
  iphone15: { deviceModel: "iPhone 15", systemVersion: "iOS 17.4", appVersion: "10.14" },
  a54: { deviceModel: "Samsung Galaxy A54", systemVersion: "Android 14", appVersion: "10.14.5" },
  oneplus11: { deviceModel: "OnePlus 11", systemVersion: "Android 14", appVersion: "11.0.2" },
};

const STORAGE_KEY_ID = "tg_web_api_id";
const STORAGE_KEY_HASH = "tg_web_api_hash";

const $ = (id) => document.getElementById(id);

let activeClient = null;
let pendingCodeResolver = null;
let pendingCodeRejecter = null;
let pendingPassResolver = null;
let pendingPassRejecter = null;
let extractedHistory = [];

// ==========================================================
// تحويل جلسة GramJS إلى صيغة Telethon StringSession v1 بدقة البايت
// الهيكل الثنائي لـ Telethon: struct.pack('>B4sH256s', dc_id, ipv4_bytes, port, auth_key)
// ثم Prefix '1' + URL-Safe Base64 (مع الحفاظ على '=').
// ==========================================================
function toTelethonStringSession(session) {
  const dcId = Number(session.dcId);
  if (!dcId || dcId < 1 || dcId > 5) {
    throw new Error("معرّف الداتا سنتر (DC ID) غير صالح: " + dcId);
  }

  let ipStr = DC_IPV4_MAP[dcId];
  const rawAddr = String(session.serverAddress || "").trim();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(rawAddr)) {
    ipStr = rawAddr;
  }

  const octets = ipStr.split(".").map((x) => Number(x));
  if (octets.length !== 4 || octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    throw new Error("تعذر تحديد عنوان IPv4 للداتا سنتر.");
  }

  const keyObj = session.authKey;
  const authKeyRaw = keyObj && typeof keyObj.getKey === "function" ? keyObj.getKey() : (keyObj && keyObj._key);
  if (!authKeyRaw || authKeyRaw.length !== 256) {
    throw new Error("مفتاح الجلسة (AuthKey) غير مكتمل.");
  }

  const port = 443; // Telethon يتصل عبر منفذ 443 لكل مراكز بيانات الإنتاج
  const packed = new Uint8Array(263);
  packed[0] = dcId & 0xff;
  packed[1] = octets[0] & 0xff;
  packed[2] = octets[1] & 0xff;
  packed[3] = octets[2] & 0xff;
  packed[4] = octets[3] & 0xff;
  packed[5] = (port >> 8) & 0xff;
  packed[6] = port & 0xff;
  packed.set(authKeyRaw, 7);

  let binary = "";
  for (let i = 0; i < packed.length; i++) {
    binary += String.fromCharCode(packed[i]);
  }
  const b64 = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_");
  return "1" + b64;
}

// ==========================================================
// أدوات الواجهة والتنبيهات
// ==========================================================
function showAlert(type, htmlMsg) {
  const el = $("statusAlert");
  el.className = "alert show alert-" + type;
  el.innerHTML = htmlMsg;
}

function hideAlert() {
  const el = $("statusAlert");
  el.className = "alert";
  el.innerHTML = "";
}

function showOnlyStep(stepId) {
  ["stepPhone", "stepCode", "step2FA", "stepResult"].forEach((id) => {
    $(id).classList.toggle("hidden", id !== stepId);
  });
}

function translateTelegramError(err) {
  const msg = String((err && (err.errorMessage || err.message)) || err || "");
  if (msg === "CANCELLED") return "تم إلغاء عملية تسجيل الدخول.";
  if (msg.includes("PHONE_NUMBER_INVALID")) return "رقم الهاتف غير صالح؛ تأكد من كتابة كود الدولة مثل +2010...";
  if (msg.includes("PHONE_NUMBER_BANNED")) return "هذا الرقم محظور من تيليجرام.";
  if (msg.includes("PHONE_CODE_INVALID")) return "كود التحقق غير صحيح؛ راجع الأرقام وأعد الإدخال.";
  if (msg.includes("PHONE_CODE_EXPIRED")) return "انتهت صلاحية الكود؛ اضغط إلغاء واطلب كوداً جديداً.";
  if (msg.includes("PASSWORD_HASH_INVALID")) return "كلمة سر التحقق بخطوتين (2FA) غير صحيحة.";
  if (msg.includes("API_ID_INVALID")) return "بيانات API_ID أو API_HASH غير صحيحة.";
  if (msg.includes("FLOOD_WAIT")) {
    const m = msg.match(/(\d+)/);
    const secs = m ? m[1] : "";
    return `تيليجرام فرض انتظار مؤقت (FloodWait ${secs ? secs + " ثانية" : ""})؛ شغّل وضع الطيران 10 ثوانٍ لتغيير IP أو انتظر قليلاً.`;
  }
  return "حدث خطأ: " + msg;
}

function pickDeviceProfile() {
  const choice = $("devicePreset").value;
  if (choice !== "random" && DEVICE_PROFILES[choice]) {
    return DEVICE_PROFILES[choice];
  }
  const keys = Object.keys(DEVICE_PROFILES);
  const k = keys[Math.floor(Math.random() * keys.length)];
  return DEVICE_PROFILES[k];
}

async function copyText(text, btnEl, originalLabel) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  }
  if (btnEl) {
    btnEl.textContent = "✅ تم النسخ!";
    setTimeout(() => {
      btnEl.textContent = originalLabel;
    }, 1800);
  }
}

function renderHistory() {
  const card = $("historyCard");
  const list = $("historyList");
  const cnt = $("historyCount");

  cnt.textContent = String(extractedHistory.length);
  if (extractedHistory.length === 0) {
    card.classList.add("hidden");
    list.innerHTML = "";
    return;
  }

  card.classList.remove("hidden");
  list.innerHTML = "";

  extractedHistory.forEach((item, idx) => {
    const row = document.createElement("div");
    row.className = "history-item";

    const info = document.createElement("div");
    info.className = "history-info";
    info.innerHTML = `<b>${item.name}</b> <small class="ltr">${item.phone} • DC${item.dcId}</small>`;

    const btn = document.createElement("button");
    btn.className = "mini-btn";
    btn.type = "button";
    btn.textContent = "📋 نسخ";
    btn.addEventListener("click", () => copyText(item.session, btn, "📋 نسخ"));

    row.appendChild(info);
    row.appendChild(btn);
    list.appendChild(row);
  });

  if (extractedHistory.length > 0 && extractedHistory.length % 5 === 0) {
    $("airplaneCount").textContent = String(extractedHistory.length);
    $("airplaneAlert").classList.add("show");
  } else {
    $("airplaneAlert").classList.remove("show");
  }
}

async function cleanupClient() {
  pendingCodeResolver = null;
  pendingCodeRejecter = null;
  pendingPassResolver = null;
  pendingPassRejecter = null;
  if (activeClient) {
    try {
      await activeClient.disconnect();
    } catch {
      // ignore disconnect errors
    }
    activeClient = null;
  }
}

function cancelOngoingLogin() {
  if (pendingCodeRejecter) pendingCodeRejecter(new Error("CANCELLED"));
  if (pendingPassRejecter) pendingPassRejecter(new Error("CANCELLED"));
  cleanupClient();
  $("sendCodeBtn").disabled = false;
  $("sendCodeBtn").textContent = "📩 طلب كود التحقق";
  showOnlyStep("stepPhone");
  showAlert("info", "تم إلغاء العملية. يمكنك إدخال رقم جديد الآن.");
}

// ==========================================================
// تحميل وحفظ API_ID / API_HASH (من #hash الرابط أو localStorage)
// ==========================================================
function initApiSettings() {
  // دعم تمرير API_ID و API_HASH عبر جزء الرابط (#api_id=...&api_hash=...) بأمان دون إرسالها لأي سيرفر
  const hashStr = window.location.hash ? window.location.hash.slice(1) : "";
  if (hashStr) {
    const params = new URLSearchParams(hashStr);
    const hId = params.get("api_id");
    const hHash = params.get("api_hash");
    if (hId) localStorage.setItem(STORAGE_KEY_ID, hId.trim());
    if (hHash) localStorage.setItem(STORAGE_KEY_HASH, hHash.trim());
    if (hId || hHash) {
      try {
        history.replaceState(null, "", window.location.pathname);
      } catch {
        // ignore
      }
    }
  }

  const savedId = localStorage.getItem(STORAGE_KEY_ID) || "";
  const savedHash = localStorage.getItem(STORAGE_KEY_HASH) || "";
  if (savedId) $("apiId").value = savedId;
  if (savedHash) $("apiHash").value = savedHash;

  if (savedId && savedHash) {
    $("apiBody").classList.add("hidden");
    $("toggleApiBtn").textContent = "إظهار/تعديل";
  }
}

// ==========================================================
// تدفق تسجيل الدخول واستخراج الجلسة
// ==========================================================
async function startLoginFlow() {
  hideAlert();
  const apiId = parseInt(($("apiId").value || "").trim(), 10);
  const apiHash = ($("apiHash").value || "").trim();
  const rawPhone = ($("phoneInput").value || "").replace(/[^\d+]/g, "").trim();

  if (!apiId || !apiHash) {
    $("apiBody").classList.remove("hidden");
    $("toggleApiBtn").textContent = "إخفاء";
    showAlert("err", "❌ أدخل <b>API_ID</b> و <b>API_HASH</b> أولاً (من my.telegram.org).");
    return;
  }

  if (rawPhone.length < 8) {
    showAlert("err", "❌ أدخل رقم هاتف صحيح مع كود الدولة مثل <code>+201012345678</code>.");
    return;
  }

  const phone = rawPhone.startsWith("+") ? rawPhone : "+" + rawPhone;
  localStorage.setItem(STORAGE_KEY_ID, String(apiId));
  localStorage.setItem(STORAGE_KEY_HASH, apiHash);

  $("sendCodeBtn").disabled = true;
  $("sendCodeBtn").textContent = "⏳ جاري الاتصال بتيليجرام وطلب الكود...";
  showAlert("info", `⏳ جاري الاتصال المباشر عبر WebSocket لطلب كود الرقم <b class="ltr">${phone}</b>...`);

  await cleanupClient();
  const profile = pickDeviceProfile();

  try {
    const client = new TelegramClient(new StringSession(""), apiId, apiHash, {
      connectionRetries: 5,
      useWSS: true,
      deviceModel: profile.deviceModel,
      systemVersion: profile.systemVersion,
      appVersion: profile.appVersion,
      langCode: "en",
      systemLangCode: "en-US",
      baseLogger: new Logger("none"),
    });
    activeClient = client;

    let fatalError = null;

    await client.start({
      phoneNumber: async () => phone,
      phoneCode: async () => {
        showAlert("ok", `📩 تم إرسال الكود للرقم <b class="ltr">${phone}</b>! أدخله أدناه الآن.`);
        $("codeInput").value = "";
        showOnlyStep("stepCode");
        $("codeInput").focus();
        return new Promise((resolve, reject) => {
          pendingCodeResolver = resolve;
          pendingCodeRejecter = reject;
        });
      },
      password: async (hint) => {
        $("twofaHint").textContent = hint ? `تلميح كلمة السر: ${hint}` : "هذا الحساب محمي بكلمة سر تحقق بخطوتين (2FA).";
        $("passwordInput").value = "";
        showAlert("info", "🛡 أدخل كلمة سر التحقق بخطوتين (2FA) لإكمال الدخول.");
        showOnlyStep("step2FA");
        $("passwordInput").focus();
        return new Promise((resolve, reject) => {
          pendingPassResolver = resolve;
          pendingPassRejecter = reject;
        });
      },
      onError: (err) => {
        const rawMsg = String((err && (err.errorMessage || err.message)) || err || "");
        if (rawMsg === "CANCELLED") {
          fatalError = err;
          return true;
        }
        // الأخطاء القابلة لإعادة المحاولة (كود خطأ أو كلمة سر خطأ) نعرضها ونسمح للمستخدم بإعادة الإدخال
        if (rawMsg.includes("PHONE_CODE_INVALID") || rawMsg.includes("PASSWORD_HASH_INVALID")) {
          showAlert("err", "⚠️ " + translateTelegramError(err));
          return false;
        }
        fatalError = err;
        return true;
      },
    });

    if (fatalError) {
      throw fatalError;
    }

    const me = await client.getMe();
    const telethonSession = toTelethonStringSession(client.session);
    const fullName = [me.firstName, me.lastName].filter(Boolean).join(" ").trim() || "Telegram User";
    const uname = me.username ? "@" + me.username : "بدون يوزر";
    const dcId = client.session.dcId;

    await cleanupClient();

    $("accountMeta").innerHTML =
      `👤 <b>${fullName}</b> (${uname})<br />` +
      `📱 <span class="ltr">${phone}</span> • ID: <span class="ltr">${me.id}</span> • <b>DC${dcId}</b>`;
    $("sessionOutput").value = telethonSession;

    extractedHistory.unshift({
      name: fullName,
      phone,
      dcId,
      session: telethonSession,
    });
    renderHistory();

    showOnlyStep("stepResult");
    showAlert("ok", "✅ <b>تم استخراج جلسة Telethon بنجاح!</b> انسخها والصقها في البوت من زر «إضافة StringSession».");
  } catch (err) {
    await cleanupClient();
    showOnlyStep("stepPhone");
    showAlert("err", "❌ " + translateTelegramError(err));
  } finally {
    $("sendCodeBtn").disabled = false;
    $("sendCodeBtn").textContent = "📩 طلب كود التحقق";
  }
}

// ==========================================================
// ربط الأزرار والأحداث
// ==========================================================
window.addEventListener("DOMContentLoaded", () => {
  initApiSettings();

  $("toggleApiBtn").addEventListener("click", () => {
    const hidden = $("apiBody").classList.toggle("hidden");
    $("toggleApiBtn").textContent = hidden ? "إظهار/تعديل" : "إخفاء";
  });

  $("saveApiBtn").addEventListener("click", () => {
    const id = ($("apiId").value || "").trim();
    const hash = ($("apiHash").value || "").trim();
    if (!id || !hash) {
      showAlert("err", "❌ أدخل API_ID و API_HASH أولاً.");
      return;
    }
    localStorage.setItem(STORAGE_KEY_ID, id);
    localStorage.setItem(STORAGE_KEY_HASH, hash);
    $("apiBody").classList.add("hidden");
    $("toggleApiBtn").textContent = "إظهار/تعديل";
    showAlert("ok", "✅ تم حفظ بيانات API محلياً على متصفحك.");
  });

  $("sendCodeBtn").addEventListener("click", startLoginFlow);

  $("submitCodeBtn").addEventListener("click", () => {
    const code = ($("codeInput").value || "").replace(/\s+/g, "").trim();
    if (!code) {
      showAlert("err", "❌ أدخل كود التحقق أولاً.");
      return;
    }
    if (pendingCodeResolver) {
      const fn = pendingCodeResolver;
      pendingCodeResolver = null;
      pendingCodeRejecter = null;
      showAlert("info", "⏳ جاري التحقق من الكود...");
      fn(code);
    }
  });

  $("submit2faBtn").addEventListener("click", () => {
    const pw = $("passwordInput").value || "";
    if (!pw) {
      showAlert("err", "❌ أدخل كلمة سر 2FA أولاً.");
      return;
    }
    if (pendingPassResolver) {
      const fn = pendingPassResolver;
      pendingPassResolver = null;
      pendingPassRejecter = null;
      showAlert("info", "⏳ جاري التحقق من كلمة السر...");
      fn(pw);
    }
  });

  $("cancelLoginBtn").addEventListener("click", cancelOngoingLogin);
  $("cancel2faBtn").addEventListener("click", cancelOngoingLogin);

  $("copySessionBtn").addEventListener("click", () => {
    copyText($("sessionOutput").value, $("copySessionBtn"), "📋 نسخ الجلسة");
  });

  $("newLoginBtn").addEventListener("click", () => {
    hideAlert();
    $("phoneInput").value = "";
    showOnlyStep("stepPhone");
    $("phoneInput").focus();
  });

  $("clearHistoryBtn").addEventListener("click", () => {
    extractedHistory = [];
    renderHistory();
  });

  $("downloadAllBtn").addEventListener("click", () => {
    if (!extractedHistory.length) return;
    const content = extractedHistory
      .map((x) => `${x.phone} | ${x.name} | DC${x.dcId}\n${x.session}`)
      .join("\n\n");
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `telethon_sessions_${Date.now()}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });

  // دعم زر Enter في الحقول
  $("phoneInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("sendCodeBtn").click();
  });
  $("codeInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("submitCodeBtn").click();
  });
  $("passwordInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("submit2faBtn").click();
  });
});
