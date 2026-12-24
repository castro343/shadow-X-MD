// © 2026 SHADOW. All Rights Reserved.

// ======================================================
// QUIET NOISY LOGS (must run before anything else)
// libsignal prints huge "Closing session: SessionEntry {...}" dumps
// through console.log/info/warn. Dropping them saves memory + CPU.
// ======================================================
for (const k of ["log", "info", "warn"]) {
  const original = console[k];

  console[k] = (...args) => {
    if (
      typeof args[0] === "string" &&
      /^(Closing|Opening|Removing|Migrating).*session/i.test(args[0])
    ) return;

    original(...args);
  };
}

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const QRCode = require("qrcode");
const webpush = require("web-push");
const express = require("express");
const pino = require("pino");
const chalk = require("chalk");
const { Boom } = require("@hapi/boom");
const { smsg } = require("./library/serialize");
const { usePostgresAuthState, getAllSavedSessions, deleteSession, promoteAuthState, getSessionSettings, saveSessionSettings, saveControlToken, getControlToken, flushPendingWrites, savePushSubscription, getPushSubscriptions, getPushSubscriptionCount, updatePushPreferences, updatePushSeen, deletePushSubscription, getDueInactivityPushSubscriptions, markPushInactivityStage, getPulseWelcomeChoice, setPulseWelcomeChoice } = require("./library/postgresAuth");
const tenant = require("./library/tenant");
const config = () => require("./settings/config");

const PUSH_PUBLIC_KEY = process.env.WEB_PUSH_PUBLIC_KEY || "";
const PUSH_PRIVATE_KEY = process.env.WEB_PUSH_PRIVATE_KEY || "";
let pushConfigured = false;
if (PUSH_PUBLIC_KEY && PUSH_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(process.env.WEB_PUSH_SUBJECT || "https://shadow-x-md-b6ya.onrender.com", PUSH_PUBLIC_KEY, PUSH_PRIVATE_KEY);
    pushConfigured = true;
    console.log("[SHADOW PULSE] Web Push configured.");
  } catch (error) { console.error("[SHADOW PULSE] Invalid VAPID configuration:", error.message); }
} else {
  console.warn("[SHADOW PULSE] Push disabled until WEB_PUSH_PUBLIC_KEY and WEB_PUSH_PRIVATE_KEY are configured.");
}
const DEFAULT_PUSH_PREFERENCES = { funny: true, botStatus: true, updates: true, security: true };
const INACTIVITY_MESSAGES = {
  1: { title: "SHADOW misses you 👀", body: "Don't you miss me, buddy? It's been a few hours." },
  2: { title: "Bro, where did you go? 😂", body: "I'm still here, keeping the lights on. Come say hi." },
  3: { title: "Look who we haven't seen! 👑", body: "Your SHADOW dashboard is waiting for your grand return." }
};
async function sendPushToSession(sessionId, payload, category) {
  if (!pushConfigured) return { attempted: 0, sent: 0, failed: 0, skipped: 0, reason: "Push is not configured." };
  const subscriptions = await getPushSubscriptions(sessionId);
  const results = await Promise.all(subscriptions.map(async row => {
    if (category && row.preferences && row.preferences[category] === false) {
      return { status: "skipped", reason: "Disabled by preference" };
    }
    try {
      const result = await webpush.sendNotification(row.subscription, JSON.stringify({
        title: payload.title || "SHADOW X MD",
        body: payload.body || "There's an update waiting for you.",
        url: payload.url || "/",
        tag: payload.tag || "shadow-pulse"
      }), { TTL: 86400, urgency: "normal" });
      console.log("[SHADOW PULSE] Push accepted by provider:", result.statusCode || 201, "subscription", row.id);
      return { status: "sent", statusCode: result.statusCode || 201 };
    } catch (error) {
      console.error("[SHADOW PULSE] Push delivery failed:", {
        statusCode: error.statusCode || null,
        message: error.message,
        body: error.body || null,
        subscriptionId: row.id
      });
      if (error.statusCode === 404 || error.statusCode === 410) {
        await deletePushSubscription(sessionId, row.subscription.endpoint).catch(() => {});
      }
      return { status: "failed", statusCode: error.statusCode || null, reason: error.message };
    }
  }));
  return {
    attempted: results.length,
    sent: results.filter(item => item.status === "sent").length,
    failed: results.filter(item => item.status === "failed").length,
    skipped: results.filter(item => item.status === "skipped").length,
    failures: results.filter(item => item.status === "failed").map(item => ({ statusCode: item.statusCode, reason: item.reason }))
  };
}
async function runInactivityPushSweep() {
  if (!pushConfigured) return;
  try {
    const due = await getDueInactivityPushSubscriptions();
    for (const row of due) {
      const stage = Number(row.inactivity_stage || 0) + 1;
      const message = INACTIVITY_MESSAGES[stage];
      if (!message) continue;
      try {
        await webpush.sendNotification(row.subscription, JSON.stringify({
          title: message.title, body: message.body, url: "/", tag: "shadow-pulse-inactivity-" + stage
        }), { TTL: 86400, urgency: "low" });
        await markPushInactivityStage(row.id, stage);
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 410) await deletePushSubscription(row.session_id, row.subscription.endpoint).catch(() => {});
        else console.warn("[SHADOW PULSE] Inactivity delivery failed:", error.statusCode || error.message);
      }
    }
  } catch (error) { console.error("[SHADOW PULSE] Inactivity sweep failed:", error.message); }
}


// ======================================================
// PROCESS DIAGNOSTICS
// ======================================================

process.on("uncaughtException", err => {
  console.error("🔥 [UNCAUGHT EXCEPTION]", err?.stack || err);
  process.exitCode = 1;
});

process.on("unhandledRejection", reason => {
  console.error("🔥 [UNHANDLED REJECTION]", reason?.stack || reason);
});

process.on("exit", code => {
  console.log(`🛑 Node process exiting. Exit code: ${code}`);
});

let shutdownStarted = false;

async function gracefulShutdown(signal) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  console.log(`⚠️ Received ${signal}; safely flushing WhatsApp session data...`);

  const forceExit = setTimeout(() => {
    console.error("[SHUTDOWN] Grace period expired; forcing process exit.");
    process.exit(1);
  }, 25000);
  forceExit.unref();

  const sockets = [...activeSockets.values()];
  for (const sock of sockets) sock._manualDisconnect = true;
  await Promise.allSettled(sockets.map(sock =>
    typeof sock._flushAuth === "function" ? sock._flushAuth() : Promise.resolve()
  ));
  await flushPendingWrites();
  for (const sock of sockets) {
    try { sock.end(undefined); } catch {}
  }
  await flushPendingWrites();
  clearTimeout(forceExit);
  console.log("[SHUTDOWN] Session writes flushed; exiting cleanly.");
  process.exit(0);
}

process.on("SIGTERM", () => { gracefulShutdown("SIGTERM").catch(err => { console.error("[SHUTDOWN ERROR]", err); process.exit(1); }); });
process.on("SIGINT", () => { gracefulShutdown("SIGINT").catch(err => { console.error("[SHUTDOWN ERROR]", err); process.exit(1); }); });

const originalConsoleError = console.error;

console.error = (...args) => {
  const message = args.join(" ");

  if (
    message.includes("Bad MAC") ||
    message.includes("Session error") ||
    message.includes("verifyMAC") ||
    message.includes("Failed to decrypt") ||
    message.includes("decryptWithSessions") ||
    message.includes("closed session")
  ) return;

  originalConsoleError(...args);
};

// ======================================================
// NGROK CONFIGURATION
// ======================================================

const NGROK_AUTHTOKEN = process.env.NGROK_AUTHTOKEN || "";
const NGROK_DOMAIN =
  process.env.NGROK_DOMAIN || "";

// ======================================================
// LIMITS
// ======================================================

// Maximum number of WhatsApp sessions this server will run.
// Change with the MAX_SESSIONS environment variable.
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS) || 20;

// Skip receiving statuses for accounts that don't use autostatus.
// Set FILTER_STATUS=0 in the environment to turn this off
// (e.g. if another plugin needs to see every status).
const FILTER_STATUS = process.env.FILTER_STATUS !== "0";

// ======================================================
// EXPRESS SERVER
// ======================================================

const app = express();

app.use(express.json({ limit: "100kb" }));

app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header(
    "Access-Control-Allow-Headers",
    "Content-Type, ngrok-skip-browser-warning, Authorization"
  );
  res.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

  if (req.method === "OPTIONS") {
    return res.sendStatus(200);
  }

  next();
});

// ======================================================
app.get("/intro.mp4", (req, res) => {
  res.type("video/mp4");
  res.sendFile(path.join(__dirname, "intro.mp4"), err => {
    if (err && !res.headersSent) res.sendStatus(err.statusCode || 404);
  });
});

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));

// Serve only the dashboard assets explicitly (do not expose the project root).
app.get("/sw.js", (req, res) => {
  res.set("Service-Worker-Allowed", "/");
  res.set("Cache-Control", "no-cache");
  res.sendFile(path.join(__dirname, "sw.js"));
});
for (const asset of ["glass.css", "glass.js", "shadow-3d.css", "shadow-3d.js"]) {
  app.get("/" + asset, (req, res) => {
    res.sendFile(path.join(__dirname, asset), err => {
      if (err && !res.headersSent) res.sendStatus(err.statusCode || 404);
    });
  });
}

// SESSION MANAGEMENT
// ======================================================

const sessionsDir = path.join(__dirname, "sessions");

fs.mkdirSync(sessionsDir, { recursive: true });

const processStartedAt = new Date().toISOString();
let dashboardCommandCount = 0;
let dashboardLastCommandAt = null;

const activeSockets = new Map();
const startingSockets = new Set();
const adminRefreshes = new Set();
const reconnectTimers = new Map();
const reconnectAttempts = new Map();
const pairingSockets = new Map();
const qrPairingSessions = new Map();

const store = new Map();

// Settings cache with a short expiry so changes made by commands
// (which write the settings file directly) are picked up quickly.
const settingsCache = new Map();
const SETTINGS_TTL = 5000;

function cacheGet(phone) {
  const entry = settingsCache.get(phone);
  return entry && Date.now() - entry.t < SETTINGS_TTL ? entry.v : null;
}

function cacheSet(phone, value) {
  settingsCache.set(phone, { t: Date.now(), v: value });
}

function readSettingsFile(phone) {
  try {
    const sock = { user: { id: `${phone}@s.whatsapp.net` } };
    const data = tenant.read(sock, "settings.json", {});
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch (err) {
    console.log(`[SETTINGS] Could not read ${phone}:`, err.message);
  }
  return {};
}

let baileys;
let cachedVersionPromise;

// The service previously received this revision directly from WhatsApp Web.
// Baileys rc14 can silently return its bundled revision with isLatest:false
// when sw.js is rate-limited. Never downgrade below the last observed live
// revision: doing so is known to trigger 405 / "Couldn't link device".
const MIN_KNOWN_GOOD_WA_REVISION = [2, 3000, 1056658690];

function compareWaVersions(left, right) {
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] || 0) - (right[i] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

async function getWaVersion() {
  if (!cachedVersionPromise) {
    cachedVersionPromise = (async () => {
      try {
        // One shared lookup per process prevents every saved session from
        // hammering WhatsApp Web's sw.js endpoint during a restart.
        const result = await baileys.fetchLatestWaWebVersion();
        const candidate = result?.version;
        const isUsableLiveVersion =
          result?.isLatest === true &&
          Array.isArray(candidate) &&
          candidate.length === 3 &&
          compareWaVersions(candidate, MIN_KNOWN_GOOD_WA_REVISION) >= 0;

        if (isUsableLiveVersion) {
          console.log(`[WA VERSION] Using verified live WhatsApp Web revision ${candidate.join(".")}`);
          return candidate;
        }

        console.warn("[WA VERSION] Rejected stale/unverified WhatsApp Web response:", {
          version: Array.isArray(candidate) ? candidate.join(".") : null,
          isLatest: result?.isLatest === true,
          minimumAccepted: MIN_KNOWN_GOOD_WA_REVISION.join("."),
          error: result?.error?.message || null
        });
      } catch (liveError) {
        console.warn("[WA VERSION] Live lookup failed:", liveError?.message || liveError);
      }

      // Keep pairing usable during sw.js 429/503 responses, but never fall
      // back to the stale rc14 bundled revision that WhatsApp rejects.
      let selected = MIN_KNOWN_GOOD_WA_REVISION;
      try {
        const fallback = await baileys.fetchLatestBaileysVersion();
        if (
          fallback?.isLatest === true &&
          Array.isArray(fallback.version) &&
          compareWaVersions(fallback.version, selected) > 0
        ) {
          selected = fallback.version;
        }
      } catch (fallbackError) {
        console.warn("[WA VERSION] Baileys fallback lookup failed:", fallbackError?.message || fallbackError);
      }

      console.warn(`[WA VERSION] Using last-known-good revision ${selected.join(".")} (no downgrade)`);
      return selected;
    })().catch(error => {
      cachedVersionPromise = null;
      throw error;
    });
  }

  return cachedVersionPromise;
}

global.ghostMode = false;
global.pollCache = new Map();
global.currentSock = null;

// How many session slots are in use or reserved
function slotsInUse() {
  return (
    activeSockets.size +
    startingSockets.size +
    pairingSockets.size +
    reconnectTimers.size
  );
}

function atCapacity() {
  return slotsInUse() >= MAX_SESSIONS;
}

// ======================================================
// MEMORY CLEANUP
// ======================================================

setInterval(() => {
  store.clear();
  global.pollCache.clear();

  if (global.gc) global.gc();
}, 10 * 60 * 1000);

// ======================================================
// HANDLER IMPORTS
// ======================================================

let autoStatusHandler;

try {
  autoStatusHandler = require("./plugins/autostatus");
} catch {
  autoStatusHandler = {
    handleStatusUpdate: () => Promise.resolve()
  };
}

let messageHandler;

try {
  messageHandler = require("./message");
  console.log("✅ Message Handler loaded successfully!");
} catch (err) {
  console.log("❌ FAILED TO LOAD message.js:", err.message);
  messageHandler = async () => {};
}

const funnyDeleted = [
  "🕵️‍♂️ Someone deleted a message, but I saved it! 🛡️",
  "📝 Deleted message rescued:"
];

// ======================================================
// COMMON HELPERS
// ======================================================

function validPhone(value) {
  return (
    typeof value === "string" &&
    /^\d{10,15}$/.test(value)
  );
}

function clearReconnectTimer(phoneNumber) {
  const timer = reconnectTimers.get(phoneNumber);

  if (timer) {
    clearTimeout(timer);
    reconnectTimers.delete(phoneNumber);
  }
}

function scheduleReconnect(phoneNumber, requestedDelay) {
  if (reconnectTimers.has(phoneNumber) || startingSockets.has(phoneNumber)) return;

  const attempt = (reconnectAttempts.get(phoneNumber) || 0) + 1;
  reconnectAttempts.set(phoneNumber, attempt);
  const backoff = Math.min(5 * 60 * 1000, 5000 * (2 ** Math.min(attempt - 1, 6)));
  const jitter = Math.floor(Math.random() * 1500);
  const wait = Number.isFinite(requestedDelay) ? requestedDelay : backoff + jitter;

  console.log(`[RECOVERY] ${phoneNumber} retry ${attempt} scheduled in ${Math.ceil(wait / 1000)}s.`);
  const timer = setTimeout(() => {
    reconnectTimers.delete(phoneNumber);
    startBot(phoneNumber).catch(err => {
      console.error(`[${phoneNumber}] Reconnect error:`, err?.stack || err);
      scheduleReconnect(phoneNumber);
    });
  }, wait);
  reconnectTimers.set(phoneNumber, timer);
}

function formatUptime(seconds) {
  const total = Math.floor(Number(seconds) || 0);

  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  return [
    days ? `${days}d` : null,
    hours ? `${hours}h` : null,
    minutes ? `${minutes}m` : null,
    `${secs}s`
  ].filter(Boolean).join(" ");
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ======================================================
// RATE LIMITER
// ======================================================

const rateLimits = new Map();

const PAIR_IP_WINDOW = 60 * 60 * 1000;
const PAIR_IP_LIMIT = 30;
const PAIR_PHONE_WINDOW = 15 * 60 * 1000;
const PAIR_PHONE_LIMIT = 5;

function rateLimiter(req, res, next) {
  const phoneNumber = req.body?.phoneNumber;

  // Don't penalize malformed form submissions; the route returns the
  // correct validation message for those.
  if (!validPhone(phoneNumber)) return next();

  const forwarded = String(
    req.headers["x-forwarded-for"] || ""
  ).split(",")[0].trim();

  const ip =
    forwarded ||
    req.socket.remoteAddress ||
    "unknown";

  const now = Date.now();
  const checks = [
    {
      key: `ip:${ip}`,
      window: PAIR_IP_WINDOW,
      limit: PAIR_IP_LIMIT,
      message: "Too many pairing requests from this network. Please wait a little and try again."
    },
    {
      key: `phone:${phoneNumber}`,
      window: PAIR_PHONE_WINDOW,
      limit: PAIR_PHONE_LIMIT,
      message: "Too many pairing attempts for this number. Wait a few minutes before requesting another code."
    }
  ];

  const prepared = checks.map(check => {
    const times = (rateLimits.get(check.key) || [])
      .filter(time => now - time < check.window);
    return { ...check, times };
  });

  // Check both buckets before recording either, so a blocked attempt
  // doesn't consume capacity in the other bucket.
  for (const check of prepared) {
    if (check.times.length >= check.limit) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((check.window - (now - check.times[0])) / 1000)
      );

      res.set("Retry-After", String(retryAfterSeconds));
      return res.status(429).json({
        success: false,
        error: check.message,
        retryAfterSeconds
      });
    }
  }

  for (const check of prepared) {
    check.times.push(now);
    rateLimits.set(check.key, check.times);
  }

  // Bound memory and remove expired buckets.
  if (rateLimits.size > 2000) {
    for (const [key, times] of rateLimits) {
      const window = key.startsWith("phone:")
        ? PAIR_PHONE_WINDOW
        : PAIR_IP_WINDOW;
      if (!times.length || now - times[times.length - 1] >= window) {
        rateLimits.delete(key);
      }
    }
  }

  next();
}

// ======================================================
// SOCKET HANDLERS
// ======================================================

function attachHandlers(sock, phoneNumber) {
  let channelJid = null;
  let channelName = config().newsletter.name || "SHADOW X MD";

  // Resolve the channel invite supplied by the SHADOW owner. Never fall back
  // to the original fork's channel ID.
  const channelReady = (async () => {
    const newsletter = config().newsletter || {};
    if (newsletter.inviteCode) {
      try {
        const metadata = await sock.newsletterMetadata("invite", newsletter.inviteCode);
        if (metadata && metadata.id) {
          channelJid = metadata.id.endsWith("@newsletter")
            ? metadata.id
            : `${metadata.id}@newsletter`;
          channelName = metadata.name || metadata.thread_metadata?.name?.text || channelName;
          newsletter.id = channelJid.replace("@newsletter", "");
          newsletter.name = channelName;
          console.log("[SHADOW] Channel resolved:", channelName, channelJid);
          return;
        }
      } catch (error) {
        console.error("[SHADOW] Could not resolve configured channel invite:", error.message);
      }
    }

    const configuredId = String(newsletter.id || "").trim();
    if (configuredId) {
      channelJid = configuredId.endsWith("@newsletter")
        ? configuredId
        : `${configuredId}@newsletter`;
      newsletter.id = channelJid.replace("@newsletter", "");
      console.log("[SHADOW] Using configured channel ID:", channelJid);
    } else {
      console.warn("[SHADOW] No channel resolved; channel attribution is disabled.");
    }
  })();

  // ----------------------------------------------------
  // SETTINGS
  // ----------------------------------------------------

  const loadGlobalSettings = async () => {
    const defaults = {
      autoread: false,
      autotyping: false,
      autorecording: false,
      autoreact: false,
      antidelete: false,
      antiedit: false,
      antilink: false,
      chreact: {
        enabled: false,
        emojis: ["💬"]
      },
      prefix: "."
    };

    const cached = cacheGet(phoneNumber);

    if (cached) return cached;

    const saved = readSettingsFile(phoneNumber);

    const merged = {
      ...defaults,
      ...saved,
      chreact: {
        ...defaults.chreact,
        ...(saved?.chreact && typeof saved.chreact === "object"
          ? saved.chreact
          : {})
      }
    };

    cacheSet(phoneNumber, merged);
    return merged;
  };

  // ----------------------------------------------------
  // AUTO BIO
  // ----------------------------------------------------

  const updateAutobio = async () => {
    try {
      const cfg = tenant.read(sock, "autobio.json", {
        enabled: 0
      });

      if (cfg?.enabled === 1) {
        const bios = [
          "⚡ Built different.",
          "🥶 I don't do small talk.",
          "🛑 Zero tolerance.",
          "💼 Efficiency is my only language.",
          "🤖 I run on code.",
          "🧊 Cold hearted.",
          "📵 Call me? I'll block you.",
          "👑 The system doesn't sleep.",
          "⚙️ Programmed for perfection.",
          "🔇 Actions over words."
        ];

        await sock.updateProfileStatus(
          bios[Math.floor(Math.random() * bios.length)]
        );
      }
    } catch {}
  };

  sock._autobioInterval = setInterval(
    updateAutobio,
    60 * 60 * 1000
  );

  sock._autobioTimeout = setTimeout(updateAutobio, 5000);

  // ----------------------------------------------------
  // ANTICALL
  // ----------------------------------------------------

  sock.ev.on("call", async calls => {
    try {
      const callConfig = tenant.read(sock, "anticall.json", {
        enabled: 0,
        block: 0
      });

      if (callConfig.enabled !== 1) return;

      for (const call of calls) {
        if (call.status !== "offer") continue;

        await sock.rejectCall(call.id, call.from);

        if (callConfig.block === 1) {
          await sock.updateBlockStatus(
            call.from,
            "block"
          ).catch(() => {});
        } else {
          await sock.sendMessage(call.from, {
            text:
              `⚡ *SHADOW X MD*\n` +
              `──────────────────\n` +
              `📵 *Call Blocked!*\n` +
              `Drop a text message and let's get to work. 🤖💸`,
            contextInfo: {
              forwardingScore: 999,
              isForwarded: true,
              forwardedNewsletterMessageInfo: {
                newsletterJid: channelJid,
                newsletterName: channelName
              }
            }
          });
        }
      }
    } catch {}
  });

  // ----------------------------------------------------
  // INCOMING MESSAGES
  // ----------------------------------------------------

  let tenantReady = tenant.hydrate(sock).catch(err => {
    console.error("[TENANT] Session data restore failed:", err.message);
  });

  sock.ev.on("messages.upsert", async chatUpdate => {
    try {
      await tenantReady;
      if (!chatUpdate.messages?.length) return;

      const globalSettings = await loadGlobalSettings();

      // Only keep message text in memory when anti-delete / anti-edit needs it
      const adRaw = globalSettings.antidelete;
      const antideleteOn =
        adRaw && typeof adRaw === "object"
          ? adRaw.enabled === true
          : !!adRaw;
      const needStore = antideleteOn || !!globalSettings.antiedit;

      for (const mek of chatUpdate.messages) {
        try {
          const remote = mek.key?.remoteJid;

          if (remote === "status@broadcast") {
            if (autoStatusHandler.handleStatusUpdate) {
              Promise.resolve(
                autoStatusHandler.handleStatusUpdate(sock, {
                  messages: [mek]
                })
              ).catch(() => {});
            }

            continue;
          }

          if (!mek.message) continue;

          const messageText =
            mek.message?.conversation ||
            mek.message?.extendedTextMessage?.text ||
            "";

          const isCmd = messageText.startsWith(
            globalSettings.prefix
          );

          if (remote && remote.endsWith("@newsletter")) {
            if (
              mek.message.pollCreationMessage ||
              mek.message.pollCreationMessageV3
            ) {
              global.pollCache.set(
                `${phoneNumber}:${mek.key.id}`,
                mek
              );
            }

            // Cached read (tenant.read caches the file for a few seconds)
            let autoReactChannels = {};

            try {
              autoReactChannels = tenant.read(
                sock,
                "channel_automation.json",
                {}
              ) || {};
            } catch {}

            if (autoReactChannels[remote]) {
              const emojis = [
                "🔥", "💯", "🚀", "❤️", "😂",
                "⚡", "🎉", "👑", "💎", "🤯"
              ];

              (async () => {
                for (const emoji of emojis) {
                  try {
                    if (sock.newsletterReact) {
                      await sock.newsletterReact(
                        remote,
                        mek.key.id,
                        emoji
                      );
                    } else {
                      await sock.relayMessage(remote, {
                        reactionMessage: {
                          key: {
                            remoteJid: remote,
                            id: mek.key.id,
                            fromMe: false
                          },
                          text: emoji,
                          senderTimestampMs: Date.now()
                        }
                      }, {});
                    }
                  } catch {
                    break;
                  }

                  await delay(1500);
                }
              })();

            } else if (isCmd) {
              // Command reactions are cosmetic. Never wait for WhatsApp to
              // acknowledge them before dispatching the actual command.
              try {
                const reactionTask = sock.newsletterReact
                  ? sock.newsletterReact(remote, mek.key.id, "⚡")
                  : sock.relayMessage(remote, {
                      reactionMessage: {
                        key: {
                          remoteJid: remote,
                          id: mek.key.id,
                          fromMe: false
                        },
                        text: "⚡",
                        senderTimestampMs: Date.now()
                      }
                    }, {});
                Promise.resolve(reactionTask).catch(() => {});
              } catch {}

            } else {
              const cr = globalSettings.chreact || {
                enabled: false,
                emojis: ["💬"]
              };

              if (cr.enabled) {
                for (const emoji of cr.emojis || []) {
                  try {
                    if (sock.newsletterReact) {
                      await sock.newsletterReact(
                        remote,
                        mek.key.id,
                        emoji
                      );
                    } else {
                      await sock.relayMessage(remote, {
                        reactionMessage: {
                          key: {
                            remoteJid: remote,
                            id: mek.key.id,
                            fromMe: false
                          },
                          text: emoji,
                          senderTimestampMs: Date.now()
                        }
                      }, {});
                    }

                    await delay(1000);
                  } catch {}
                }
              }
            }
          }

          if (isCmd) {
            dashboardCommandCount += 1;
            dashboardLastCommandAt = new Date().toISOString();

            const senderNumber =
              mek.key.participant?.split("@")[0] ||
              mek.key.remoteJid?.split("@")[0] ||
              "unknown";

            console.log(
              `[CMD] ${phoneNumber} | ${senderNumber} | ${messageText.substring(0, 30)}`
            );
          }

          const m = await smsg(sock, mek);

          m.prefix = globalSettings.prefix;
          m.globalSettings = globalSettings;

          if (m.text && needStore) {
            store.set(`${phoneNumber}:${mek.key.id}`, {
              text: m.text || "",
              sender: m.sender,
              pushName: m.pushName || null
            });
          }

          await messageHandler(sock, m);

        } catch (err) {
          console.log(
            "⚠️ Single message process error:",
            err.message
          );
        }
      }
    } catch (err) {
      console.log("⚠️ Message handler:", err.message);
    }
  });

  // ----------------------------------------------------
  // ANTIDELETE / ANTIEDIT
  // ----------------------------------------------------

  sock.ev.on("messages.update", async updates => {
    try {
      const globalSettings = await loadGlobalSettings();
      const rawAntidelete = globalSettings.antidelete;

      const ad = rawAntidelete && typeof rawAntidelete === "object"
        ? {
            enabled: false,
            mode: "chat",
            style: "fancy",
            react: true,
            ...rawAntidelete
          }
        : {
            enabled: rawAntidelete === true,
            mode: "chat",
            style: "fancy",
            react: true
          };

      // Nothing to do if neither feature is on
      if (!ad.enabled && !globalSettings.antiedit) return;

      const ownerNumber = String(
        tenant.MAIN_OWNER || config().owner?.[0] || ""
      ).replace(/[^0-9]/g, "");

      const ownerJid = ownerNumber
        ? `${ownerNumber}@s.whatsapp.net`
        : null;

      for (const update of updates) {
        const oldMsg = store.get(
          `${phoneNumber}:${update.key.id}`
        );

        if (!oldMsg) continue;

        if (update.update?.message === null && ad.enabled) {
          const chat = update.key.remoteJid;
          if (!chat) continue;

          const isGroup = chat.endsWith("@g.us");

          const sender =
            oldMsg.sender ||
            update.key.participant ||
            chat;

          const senderNumber = sender
            .split("@")[0]
            .replace(/[^0-9]/g, "");

          let chatName = "Private Chat";

          if (isGroup) {
            try {
              const gm = await sock.groupMetadata(chat);
              chatName = gm.subject;
            } catch {}
          }

          const now = new Date();

          const deleted = (oldMsg.text || "Media")
            .replace(/\n/g, "\n│ │ ");

          const text = ad.style === "fancy"
            ? `╭───〔 👁️‍🗨️ ANTIDELETE 〕───⬣
│
│ 👤 @${senderNumber}
│ 📍 ${chatName}
│ 🕒 ${now.toLocaleTimeString()}
│ 📅 ${now.toLocaleDateString()}
│
│ 🗑️:
│ ┌─
│ │ ${deleted}
│ └─
│ 🛡️ SHADOW X MD
╰──`
            : `${funnyDeleted[0]}\n\n${oldMsg.text || "Media"}`;

          const destinations = [];

          if (ad.mode === "chat" || ad.mode === "both") {
            destinations.push(chat);
          }

          if (
            (ad.mode === "owner" || ad.mode === "both") &&
            ownerJid
          ) {
            destinations.push(ownerJid);
          }

          for (const dest of destinations) {
            const opts = {};

            if (
              isGroup &&
              ad.style === "fancy" &&
              dest === chat
            ) {
              opts.mentions = [sender];
            }

            if (ad.style === "fancy") {
              await sock.sendMessage(dest, {
                text,
                contextInfo: {
                  forwardingScore: 999,
                  isForwarded: true,
                  forwardedNewsletterMessageInfo: {
                    newsletterJid: channelJid,
                    newsletterName: channelName
                  }
                },
                ...opts
              });
            } else {
              await sock.sendMessage(dest, {
                text,
                ...opts
              });
            }

            if (ad.react && dest === chat) {
              await sock.sendMessage(dest, {
                react: {
                  text: "👀",
                  key: update.key
                }
              }).catch(() => {});
            }
          }
        }

        if (
          globalSettings.antiedit &&
          update.update?.message
        ) {
          let newText = "";

          try {
            const msg = update.update.message;
            const type = Object.keys(msg)[0];

            newText =
              msg[type]?.text ||
              msg[type]?.caption ||
              "";
          } catch {}

          if (
            oldMsg.text &&
            newText &&
            oldMsg.text !== newText
          ) {
            await sock.sendMessage(
              update.key.remoteJid,
              {
                text:
                  `✏️ Edited.\n\n` +
                  `📌 Old: ${oldMsg.text}\n` +
                  `🆕 New: ${newText}`
              }
            ).catch(() => {});
          }
        }
      }
    } catch {}
  });

  // ----------------------------------------------------
  // GROUP PARTICIPANTS
  // ----------------------------------------------------

  sock.ev.on("group-participants.update", async update => {
    try {
      const { id, participants, action } = update;

      let gs = {
        welcome: false,
        welcomeMsg: "🌟 Welcome @user!",
        goodbye: false,
        goodbyeMsg: "🚶‍♂️ @user left."
      };

      try {
        const all = tenant.read(sock, "groupSettings.json", {});
        gs = all[id] || gs;
      } catch {}

      if (action === "add") {
        for (const user of participants) {
          let isAntibot = false;

          try {
            const a = tenant.read(sock, "antibot.json", {
              enabled: 0
            });

            isAntibot = a.enabled === 1;
          } catch {}

          if (isAntibot) {
            const pInfo =
              gs.participants?.find(p => p.id === user) || {};

            const name = pInfo.notify || pInfo.name || "";

            if (
              name.toLowerCase().includes("bot") ||
              name.toLowerCase().includes("baileys")
            ) {
              await sock.groupParticipantsUpdate(
                id,
                [user],
                "remove"
              ).catch(() => {});

              await sock.sendMessage(id, {
                text: `🤖 Removed a bot: ${name}`
              });

              continue;
            }
          }

          let isAntiforeign = false;
          let foreignCode = "";

          try {
            const a = tenant.read(sock, "antiforeign.json", {
              enabled: 0,
              code: ""
            });

            isAntiforeign = a.enabled === 1;
            foreignCode = a.code || "";
          } catch {}

          if (isAntiforeign && foreignCode) {
            const num = user.split("@")[0];

            if (num.startsWith(foreignCode)) {
              await sock.groupParticipantsUpdate(
                id,
                [user],
                "remove"
              ).catch(() => {});

              await sock.sendMessage(id, {
                text:
                  `🚫 Kicked @${num} ` +
                  `(Foreign number: +${foreignCode})`,
                mentions: [user]
              });

              continue;
            }
          }
        }
      }

      if (action === "add" && gs.welcome) {
        for (const user of participants) {
          await sock.sendMessage(id, {
            text: gs.welcomeMsg.replace(
              /@user/g,
              `@${user.split("@")[0]}`
            ),
            mentions: [user]
          });
        }
      }

      if (action === "remove" && gs.goodbye) {
        for (const user of participants) {
          await sock.sendMessage(id, {
            text: gs.goodbyeMsg.replace(
              /@user/g,
              `@${user.split("@")[0]}`
            ),
            mentions: [user]
          });
        }
      }
    } catch {}
  });

  // ----------------------------------------------------
  // TIMED TASKS
  // ----------------------------------------------------

  sock._newsletterFollowTimeout = setTimeout(async () => {
    try {
      await channelReady;
      if (channelJid) await sock.newsletterFollow(channelJid);
    } catch (error) {
      console.error("[SHADOW] Channel follow failed:", error.message);
    }
  }, 3000);

  sock._onlineNoticeTimeout = setTimeout(async () => {
    try {
      await channelReady;
      const botName = config().settings?.title || "SHADOW X MD";
      const ownerNumber = String(config().owner?.[0] || tenant.MAIN_OWNER || "").replace(/[^0-9]/g, "");
      const text =
        `╭───〔 🤖 ${botName} 〕───⬣\n\n` +
        `✅ Bot Online\n` +
        `👑 Owner: SHADOW Owner\n` +
        (ownerNumber ? `📞 Contact: wa.me/${ownerNumber}\n` : "") +
        `🔥 Ready to use.`;

      const message = { text };
      if (channelJid) {
        message.contextInfo = {
          forwardingScore: 999,
          isForwarded: true,
          forwardedNewsletterMessageInfo: {
            newsletterJid: channelJid,
            newsletterName: channelName
          }
        };
      }
      await sock.sendMessage(sock.user.id, message);
    } catch (error) {
      console.error("[SHADOW] Online notice failed:", error.message);
    }
  }, 4000);

  // Presence ping every 2 minutes (was every 20 seconds)
  sock._presenceInterval = setInterval(() => {
    if (sock.user && !sock._ghostMode) {
      sock.sendPresenceUpdate("available").catch(() => {});
    }
  }, 2 * 60 * 1000);
}

// ======================================================
// START BOT
// ======================================================

async function startBot(phoneNumber) {
  if (!validPhone(phoneNumber)) return;

  if (
    activeSockets.has(phoneNumber) ||
    startingSockets.has(phoneNumber)
  ) {
    return;
  }

  // Session cap: never run more than MAX_SESSIONS at once
  if (activeSockets.size + startingSockets.size >= MAX_SESSIONS) {
    console.log(
      chalk.yellow(
        `⛔ Session cap (${MAX_SESSIONS}) reached, not starting ${phoneNumber}`
      )
    );
    return;
  }

  startingSockets.add(phoneNumber);
  clearReconnectTimer(phoneNumber);

  console.log(
    chalk.blue(`🤖 Starting bot for ${phoneNumber} (PostgreSQL)`)
  );

  try {
    fs.mkdirSync(
      path.join(sessionsDir, phoneNumber),
      { recursive: true }
    );

    const version = await getWaVersion();

    const { state, saveCreds } = await usePostgresAuthState(phoneNumber);

    const savedSettings = await getSessionSettings(phoneNumber);
    if (savedSettings && typeof savedSettings === "object") fs.writeFileSync(path.join(sessionsDir, phoneNumber, "settings.json"), JSON.stringify(savedSettings, null, 2), { mode: 0o600 });
    const savedTokenHash = await getControlToken(phoneNumber);
    if (savedTokenHash) fs.writeFileSync(controlFile(phoneNumber), JSON.stringify({ tokenHash: savedTokenHash, restoredAt: new Date().toISOString() }, null, 2), { mode: 0o600 });

    if (activeSockets.has(phoneNumber)) return;

    const sock = baileys.default({
      version,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      auth: state,
      browser: ["Ubuntu", "Chrome", "20.0.04"],
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 30000,
      syncFullHistory: false,
      getMessage: async () => ({
        conversation: ""
      }),
      markOnlineOnConnect: false,

      // Don't receive/decrypt statuses for accounts that don't use autostatus
      shouldIgnoreJid: jid =>
        FILTER_STATUS &&
        jid === "status@broadcast" &&
        !(autoStatusHandler.isEnabled?.(sock) ?? true)
    });

    sock._phoneNumber = phoneNumber;
    sock._ghostMode = false;
    sock._manualDisconnect = false;

    global.currentSock = sock;

    const originalSendReceipt = sock.sendReceipt.bind(sock);

    sock.sendReceipt = async (jid, participant, ids, type) => {
      if (sock._ghostMode && type === "delivered") {
        return;
      }

      return originalSendReceipt(
        jid,
        participant,
        ids,
        type
      );
    };

    sock._flushAuth = saveCreds;
    sock.ev.on("creds.update", () => {
      saveCreds().catch(error => console.error(`[AUTH SAVE] ${phoneNumber}:`, error?.message || error));
    });

    activeSockets.set(phoneNumber, sock);

    sock.ev.on("connection.update", update => {
      const { connection, lastDisconnect } = update;
      if (connection) sock._connectionState = connection;

      if (connection === "open") {
        reconnectAttempts.delete(phoneNumber);
        console.log(chalk.green(`✅ [${phoneNumber}] Bot Connected!`));
        sendPushToSession(phoneNumber, { title: "SHADOW is back online ⚡", body: "Your WhatsApp bot has connected successfully.", url: "/", tag: "shadow-bot-connected" }, "botStatus").catch(() => {});
      }

      if (connection !== "close" || sock._closedHandled) {
        return;
      }

      sock._closedHandled = true;

      if (sock._autobioInterval) {
        clearInterval(sock._autobioInterval);
      }

      if (sock._pairCleanup) {
        clearTimeout(sock._pairCleanup);
      }

      if (sock._presenceInterval) {
        clearInterval(sock._presenceInterval);
      }

      if (sock._autobioTimeout) {
        clearTimeout(sock._autobioTimeout);
      }

      if (sock._newsletterFollowTimeout) {
        clearTimeout(sock._newsletterFollowTimeout);
      }

      if (sock._onlineNoticeTimeout) {
        clearTimeout(sock._onlineNoticeTimeout);
      }

      if (activeSockets.get(phoneNumber) === sock) {
        activeSockets.delete(phoneNumber);
      }

      if (global.currentSock === sock) {
        global.currentSock =
          activeSockets.values().next().value || null;
      }

      const code = new Boom(lastDisconnect?.error)
        ?.output?.statusCode;

      console.log(
        chalk.yellow(
          `⚠️ [${phoneNumber}] Connection closed. Status: ${code || "unknown"}`
        )
      );
      sendPushToSession(phoneNumber, {
        title: "SHADOW connection changed",
        body: code === 401 ? "WhatsApp logged this linked device out. Open SHADOW to review pairing." : "Your bot disconnected and SHADOW is checking recovery.",
        url: "/", tag: "shadow-bot-disconnected"
      }, "botStatus").catch(() => {});

      try {
        sock.ev.removeAllListeners();
        sock.end(undefined);
      } catch {}

      if (code !== 401 && !sock._manualDisconnect) {
        if (sock._adminRefreshInProgress) {
          console.log(chalk.blue(`🔄 [${phoneNumber}] Admin requested a safe session refresh; reconnecting with saved credentials.`));
        }
        console.log(
          chalk.yellow(
            `🔄 [${phoneNumber}] Reconnecting in 5 seconds...`
          )
        );

        scheduleReconnect(phoneNumber);
      } else {
        console.log(
          chalk.red(
            `❌ [${phoneNumber}] Logged out or manually disconnected.`
          )
        );
      }
    });

    attachHandlers(sock, phoneNumber);
    return sock;

  } catch (error) {
    console.error(chalk.red(`❌ Failed to start ${phoneNumber}:`), error?.stack || error);
    if (!shutdownStarted && !activeSockets.has(phoneNumber)) {
      // startBot still owns the startingSockets lock until finally runs.
      setTimeout(() => scheduleReconnect(phoneNumber), 1000);
    }
  } finally {
    startingSockets.delete(phoneNumber);
  }
}

global.startBot = startBot;

// Fully reboot one account's bot runtime while preserving its PostgreSQL auth state.
async function refreshBotSession(phoneNumber) {
  if (!validPhone(phoneNumber)) return { success: false, error: "Invalid phone number." };
  if (shutdownStarted) return { success: false, error: "The server is shutting down." };
  if (adminRefreshes.has(phoneNumber)) return { success: false, error: "A refresh is already in progress." };
  if (startingSockets.has(phoneNumber)) return { success: false, error: "This bot is already starting. Wait for that attempt to finish, then refresh again." };
  if (pairingSockets.has(phoneNumber)) return { success: false, error: "A pairing operation is in progress for this number. Finish it before refreshing." };

  const sock = activeSockets.get(phoneNumber) || null;
  adminRefreshes.add(phoneNumber);
  clearReconnectTimer(phoneNumber);

  if (sock) {
    sock._manualDisconnect = true;
    if (sock._autobioInterval) clearInterval(sock._autobioInterval);
    if (sock._presenceInterval) clearInterval(sock._presenceInterval);
    if (sock._autobioTimeout) clearTimeout(sock._autobioTimeout);
    if (sock._newsletterFollowTimeout) clearTimeout(sock._newsletterFollowTimeout);
    if (sock._onlineNoticeTimeout) clearTimeout(sock._onlineNoticeTimeout);
    if (sock._pairCleanup) clearTimeout(sock._pairCleanup);

    if (activeSockets.get(phoneNumber) === sock) activeSockets.delete(phoneNumber);
    if (global.currentSock === sock) {
      global.currentSock = activeSockets.values().next().value || null;
    }

    try {
      if (typeof sock._flushAuth === "function") await sock._flushAuth();
    } catch (error) {
      console.error(`[ADMIN REFRESH] Could not flush auth for ${phoneNumber}:`, error?.message || error);
    }

    // Stop the old runtime without logging out or deleting the linked-device credentials.
    try { sock.ev.removeAllListeners(); } catch {}
    try { sock.end(undefined); } catch {}
  }

  // Reset account-scoped caches for both connected and offline saved sessions.
  settingsCache.delete(phoneNumber);
  try { tenant.forget(phoneNumber); } catch (error) {
    console.error(`[ADMIN REFRESH] Tenant cache reset failed for ${phoneNumber}:`, error?.message || error);
  }
  reconnectAttempts.delete(phoneNumber);

  if (activeSockets.size + startingSockets.size >= MAX_SESSIONS) {
    adminRefreshes.delete(phoneNumber);
    return { success: false, error: "The bot session limit is currently full. Free a slot before restarting this account." };
  }

  console.log(chalk.blue(`♻️ [${phoneNumber}] Full account reboot requested; starting a fresh WhatsApp socket with saved credentials.`));

  const timer = setTimeout(async () => {
    reconnectTimers.delete(phoneNumber);
    try {
      const freshSock = await startBot(phoneNumber);
      if (!freshSock) {
        console.error(`[ADMIN REFRESH] Fresh socket could not be created for ${phoneNumber}; recovery will retry.`);
      }
    } catch (error) {
      console.error(`[ADMIN REFRESH] Restart failed for ${phoneNumber}:`, error?.stack || error);
      scheduleReconnect(phoneNumber);
    } finally {
      adminRefreshes.delete(phoneNumber);
    }
  }, sock ? 1200 : 250);
  reconnectTimers.set(phoneNumber, timer);

  return { success: true, wasConnected: !!sock };
}

// ======================================================
// SHARED SQLITE PAIRING IMPLEMENTATION
// ======================================================

async function pairAccount(phoneNumber, callbacks = {}) {
  const pairingMethod = callbacks.method === "qr" ? "qr" : "code";
  const onCode = typeof callbacks.onCode === "function" ? callbacks.onCode : () => {};
  const onQr = typeof callbacks.onQr === "function" ? callbacks.onQr : () => {};
  const onConnected = typeof callbacks.onConnected === "function" ? callbacks.onConnected : () => {};
  const onError = typeof callbacks.onError === "function" ? callbacks.onError : () => {};

  if (!validPhone(phoneNumber)) {
    throw new Error("Invalid phone number. Use 10–15 digits with country code.");
  }

  if (startingSockets.has(phoneNumber)) {
    // Give an in-flight session restore a moment to settle before starting
    // a fresh link attempt for the same number.
    for (let attempt = 0; attempt < 20 && startingSockets.has(phoneNumber); attempt++) {
      await delay(250);
    }
    if (startingSockets.has(phoneNumber)) {
      throw new Error("This account is still restoring its saved connection. Try again in a moment.");
    }
  }

  // A new click replaces the previous pending code for this number. Only
  // one temporary socket is kept alive, but users can retry immediately.
  const previousPairing = pairingSockets.get(phoneNumber);
  if (previousPairing?._cancelPairing) {
    await previousPairing._cancelPairing();
  }

  clearReconnectTimer(phoneNumber);
  const occupiedSlots = slotsInUse() - (activeSockets.has(phoneNumber) ? 1 : 0);
  if (occupiedSlots >= MAX_SESSIONS) {
    throw new Error("SHADOW is at its active session capacity. Disconnect an unused account before adding another.");
  }

  if (!baileys) throw new Error("WhatsApp connection library is not ready.");

  const sessionPath = path.join(sessionsDir, phoneNumber);
  fs.mkdirSync(sessionPath, { recursive: true });

  const version = await getWaVersion();

  // Pair with isolated, fresh credentials. The current saved session is
  // preserved until WhatsApp confirms the new link, then atomically replaced.
  const pairingSessionId = `${phoneNumber}:pairing:${crypto.randomUUID()}`;
  const { state, saveCreds } = await usePostgresAuthState(pairingSessionId);

  const tempSock = baileys.default({
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    auth: state,
    browser: baileys.Browsers.ubuntu("Chrome"),
    syncFullHistory: false,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 30000,
    markOnlineOnConnect: false
  });

  tempSock._pairingAuthId = pairingSessionId;
  pairingSockets.set(phoneNumber, tempSock);

  let codeSent = false;
  let finished = false;
  let requestTimer = null;
  let expiryTimer = null;
  let saveQueue = Promise.resolve();

  const cleanup = () => {
    if (requestTimer) clearTimeout(requestTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    requestTimer = null;
    expiryTimer = null;
    if (pairingSockets.get(phoneNumber) === tempSock) pairingSockets.delete(phoneNumber);
  };

  const stopTemporarySocket = () => {
    try {
      tempSock.ev.removeAllListeners();
      tempSock.end(undefined);
    } catch {}
  };

  const removeTemporaryAuth = async () => {
    try {
      await saveQueue;
      await deleteSession(pairingSessionId);
    } catch (error) {
      console.error("[PAIRING TEMP AUTH CLEANUP]", error?.message || error);
    }
  };

  const pauseCurrentSocket = () => {
    const oldSock = activeSockets.get(phoneNumber);
    if (!oldSock) return false;

    oldSock._manualDisconnect = true;
    if (oldSock._autobioInterval) clearInterval(oldSock._autobioInterval);
    if (oldSock._presenceInterval) clearInterval(oldSock._presenceInterval);
    if (oldSock._autobioTimeout) clearTimeout(oldSock._autobioTimeout);
    if (oldSock._newsletterFollowTimeout) clearTimeout(oldSock._newsletterFollowTimeout);
    if (oldSock._onlineNoticeTimeout) clearTimeout(oldSock._onlineNoticeTimeout);
    if (oldSock._pairCleanup) clearTimeout(oldSock._pairCleanup);
    activeSockets.delete(phoneNumber);
    if (global.currentSock === oldSock) global.currentSock = activeSockets.values().next().value || null;
    try {
      oldSock.ev.removeAllListeners();
      oldSock.end(undefined);
    } catch {}
    return true;
  };

  const fail = async (error, options = {}) => {
    if (finished) return;
    finished = true;
    cleanup();
    stopTemporarySocket();
    await removeTemporaryAuth();

    // If a previously connected bot was left running while the new link
    // was pending, its original auth state is still intact and can resume.
    if (options.resumePrevious !== false && activeSockets.has(phoneNumber) === false && state.creds.registered !== true) {
      // Do not start a second copy if a restore is already underway.
      if (!startingSockets.has(phoneNumber)) {
        const hasSavedSession = await getAllSavedSessions()
          .then(ids => ids.includes(phoneNumber))
          .catch(() => false);
        if (hasSavedSession) {
          setTimeout(() => startBot(phoneNumber).catch(() => {}), 1500);
        }
      }
    }

    try {
      await onError(error instanceof Error ? error : new Error(String(error)));
    } catch (callbackError) {
      console.error("[PAIRING CALLBACK ERROR]", callbackError);
    }
  };

  const finishSuccessfulPairing = async () => {
    if (finished) return;
    if (state.creds.registered !== true) {
      await fail(new Error("WhatsApp closed the pairing connection before confirming the new device. Generate a fresh code and try again."));
      return;
    }

    finished = true;
    cleanup();

    try {
      await saveQueue;
      await saveCreds();
      pauseCurrentSocket();
      await promoteAuthState(pairingSessionId, phoneNumber);
      stopTemporarySocket();

      try {
        await onConnected();
      } catch (callbackError) {
        console.error("[PAIR CONNECTED CALLBACK]", callbackError);
      }

      setTimeout(() => {
        startBot(phoneNumber).catch(error => {
          console.error(`[PAIR START ERROR] ${phoneNumber}:`, error);
        });
      }, 1200);
    } catch (error) {
      stopTemporarySocket();
      await removeTemporaryAuth();
      console.error("[PAIR FINALIZE ERROR]", error?.stack || error);
      try {
        await onError(new Error("WhatsApp accepted the link, but SHADOW could not save the new session. Please retry; your previous saved session was preserved."));
      } catch {}
      if (!startingSockets.has(phoneNumber)) {
        setTimeout(() => startBot(phoneNumber).catch(() => {}), 1500);
      }
    }
  };

  tempSock._cancelPairing = async () => {
    await fail(
      new Error("The previous pairing code was replaced with a fresh request."),
      { resumePrevious: false }
    );
  };

  tempSock.ev.on("creds.update", () => {
    saveQueue = saveQueue.then(() => saveCreds()).catch(error => {
      console.error("[PAIRING AUTH SAVE]", error?.message || error);
    });
  });

  tempSock.ev.on("connection.update", async update => {
    const { connection, lastDisconnect, qr } = update;

    // QR linking and phone-number code linking are separate WhatsApp
    // handshakes. Keep them mutually exclusive on this temporary socket.
    if (qr && !finished && pairingMethod === "qr") {
      try {
        await onQr(qr);
      } catch (error) {
        await fail(error);
      }
      if (!expiryTimer) {
        expiryTimer = setTimeout(() => {
          fail(new Error("This QR pairing session expired. Generate a fresh QR code and scan it promptly."));
        }, 180000);
      }
    } else if (qr && !codeSent && !requestTimer && !finished && pairingMethod === "code") {
      // Baileys emits a QR update as its readiness signal before the
      // phone-number pairing-code request is ready.
      requestTimer = setTimeout(async () => {
        try {
          if (finished || state.creds.registered === true) return;

          console.log("[PAIRING] Socket ready; requesting phone-number pairing code.");
          const code = await tempSock.requestPairingCode(phoneNumber);
          if (finished) return;

          codeSent = true;
          const formatted = code.match(/.{1,4}/g)?.join("-") || code;
          await onCode(formatted);

          expiryTimer = setTimeout(() => {
            fail(new Error("This pairing code has expired. Generate a fresh code and enter it promptly in WhatsApp."));
          }, 90000);
        } catch (error) {
          await fail(error);
        }
      }, 0);
    }

    if (connection === "open") {
      await finishSuccessfulPairing();
      return;
    }

    if (connection === "close") {
      const disconnectError = lastDisconnect?.error;
      const statusCode = new Boom(disconnectError)?.output?.statusCode;

      if (statusCode === 515 && state.creds.registered === true) {
        await finishSuccessfulPairing();
        return;
      }

      if (statusCode === 405) {
        console.warn("[PAIRING 405 DIAGNOSTIC]", {
          message: disconnectError?.message || "Connection Failure",
          data: disconnectError?.data || null,
          output: disconnectError?.output?.payload || null
        });
      }

      const message = statusCode === 401
        ? "WhatsApp rejected this pairing session (401). Generate a fresh code and try again."
        : statusCode === 405
          ? "WhatsApp rejected the connection handshake (405). SHADOW is retry-ready; generate a fresh code shortly."
          : statusCode === 408
            ? "Pairing timed out (408). Generate a new code and enter it promptly."
            : `Pairing connection closed (${statusCode || "unknown"}). Generate a fresh code and try again.`;

      await fail(new Error(message));
    }
  });

  return { started: true };
}

global.pairAccount = pairAccount;

// ======================================================
// DASHBOARD CONTROL TOKENS
// ======================================================

function controlFile(phone) {
  return path.join(
    sessionsDir,
    phone,
    "control.json"
  );
}

function hashToken(token) {
  return crypto
    .createHash("sha256")
    .update(String(token))
    .digest("hex");
}

async function issueControlToken(phone) {
  const token = crypto.randomBytes(32).toString("hex");

  fs.mkdirSync(
    path.join(sessionsDir, phone),
    { recursive: true }
  );

  fs.writeFileSync(
    controlFile(phone),
    JSON.stringify({
      tokenHash: hashToken(token),
      createdAt: new Date().toISOString()
    }, null, 2),
    { mode: 0o600 }
  );

  await saveControlToken(phone, hashToken(token));
  return token;
}

function authorized(req, phone) {
  const header = req.headers.authorization || "";

  const token = header.startsWith("Bearer ")
    ? header.slice(7)
    : "";

  if (!token || !validPhone(phone)) {
    return false;
  }

  try {
    const saved = JSON.parse(
      fs.readFileSync(controlFile(phone), "utf8")
    );

    const a = Buffer.from(saved.tokenHash || "", "hex");
    const b = Buffer.from(hashToken(token), "hex");

    return (
      a.length === b.length &&
      crypto.timingSafeEqual(a, b)
    );
  } catch {
    return false;
  }
}

// ======================================================
// DASHBOARD STATS
// ======================================================

app.get("/api/stats", (req, res) => {
  const mem = process.memoryUsage();

  const heap = mem.heapUsed / 1024 / 1024;
  const rss = mem.rss / 1024 / 1024;
  const external = mem.external / 1024 / 1024;

  res.json({
    success: true,
    connected: activeSockets.size,
    sessions: activeSockets.size,
    capacity: MAX_SESSIONS,
    pairing: pairingSockets.size,
    starting: startingSockets.size,
    status: "online",
    uptime: process.uptime(),
    uptimeFormatted: formatUptime(process.uptime()),
    memory: Math.round(heap * 100) / 100,
    rss: Math.round(rss * 100) / 100,
    external: Math.round(external * 100) / 100,
    nodeVersion: process.version,
    platform: process.platform,
    architecture: process.arch,
    timestamp: new Date().toISOString()
  });
});

// ======================================================
// DASHBOARD HEALTH
// ======================================================

app.get("/api/health", (req, res) => {
  const mem = process.memoryUsage();

  res.json({
    success: true,
    healthy: true,
    service: "SHADOW X MD API",
    uptime: process.uptime(),
    uptimeFormatted: formatUptime(process.uptime()),

    memory: {
      heapUsed: Math.round(mem.heapUsed / 1024 / 1024 * 100) / 100,
      heapTotal: Math.round(mem.heapTotal / 1024 / 1024 * 100) / 100,
      rss: Math.round(mem.rss / 1024 / 1024 * 100) / 100,
      external: Math.round(mem.external / 1024 / 1024 * 100) / 100
    },

    connections: {
      active: activeSockets.size,
      capacity: MAX_SESSIONS,
      pairing: pairingSockets.size,
      starting: startingSockets.size,
      reconnecting: reconnectTimers.size
    },

    runtime: {
      node: process.version,
      platform: process.platform,
      architecture: process.arch
    },

    processStartedAt,
    reconnecting: reconnectTimers.size,
    reconnectAttempts: [...reconnectAttempts.values()].reduce((total, count) => total + count, 0),
    commandsReceived: dashboardCommandCount,
    lastCommandAt: dashboardLastCommandAt,
    timestamp: new Date().toISOString()
  });
});

// ======================================================
// Protected SHADOW-X-MD administrator API.
require("./library/adminDashboard")(app, {
  getAllSavedSessions, deleteSession, activeSockets, pairingSockets, startingSockets, reconnectTimers,
  refreshBot: refreshBotSession,
  processStartedAt, maxSessions: MAX_SESSIONS,
  getCommandCount: () => dashboardCommandCount,
  getLastCommandAt: () => dashboardLastCommandAt,
  sessionsDir, path, fs, settingsCache, tenant
});

// DASHBOARD STATUS
// ======================================================

app.get("/api/status", (req, res) => {
  const phone = req.query.phoneNumber;

  if (!validPhone(phone)) {
    return res.status(400).json({
      connected: false
    });
  }

  return res.json({
    connected: activeSockets.has(phone)
  });
});

// ======================================================
// DASHBOARD PAIRING
// ======================================================

app.post(
  "/api/pair",
  async (req, res) => {
    const adminControls = app.locals.shadowAdminControls ? app.locals.shadowAdminControls() : { maintenanceMode: false, pairingEnabled: true };
    if (adminControls.maintenanceMode) return res.status(503).json({ success: false, error: "SHADOW-X-MD is temporarily in maintenance mode. Please try again later." });
    if (!adminControls.pairingEnabled) return res.status(503).json({ success: false, error: "New pairing requests are temporarily paused. Existing linked sessions are unaffected." });
    app.locals.shadowAdminActivity?.("Pairing requested", "A new WhatsApp pairing request was received.");
    const { phoneNumber } = req.body || {};
    const method = req.body?.method === "qr" ? "qr" : "code";
    const qrSessionId = method === "qr" ? crypto.randomUUID() : null;

    if (!validPhone(phoneNumber)) {
      return res.status(400).json({
        success: false,
        error: "Invalid number format."
      });
    }

    const existingControl = fs.existsSync(controlFile(phoneNumber));
    const hasValidControl = existingControl && authorized(req, phoneNumber);

    // A physical WhatsApp confirmation is the ownership check for re-linking.
    // Do not block a returning number just because its old browser token is absent.
    // If the browser lost its token, issue a replacement but only persist it
    // after WhatsApp confirms that the device has actually linked.
    const controlToken = hasValidControl
      ? null
      : crypto.randomBytes(32).toString("hex");

    if (qrSessionId) {
      qrPairingSessions.set(qrSessionId, {
        phoneNumber,
        qr: null,
        status: "waiting",
        updatedAt: Date.now(),
        error: null
      });
      const cleanupQrSession = setTimeout(() => qrPairingSessions.delete(qrSessionId), 10 * 60 * 1000);
      cleanupQrSession.unref?.();
    }

    try {
      await pairAccount(phoneNumber, {
        method,
        onCode: code => {
          if (res.headersSent) return;

          res.json({
            success: true,
            phoneNumber,
            code,
            controlToken
          });
        },

        onQr: async rawQr => {
          const qr = await QRCode.toDataURL(rawQr, {
            errorCorrectionLevel: "H",
            type: "image/png",
            margin: 3,
            width: 360,
            color: { dark: "#080808", light: "#FFFFFF" }
          });
          const session = qrPairingSessions.get(qrSessionId);
          if (!session) return;
          session.qr = qr;
          session.status = "waiting";
          session.updatedAt = Date.now();
          if (!res.headersSent) {
            res.json({
              success: true,
              phoneNumber,
              method: "qr",
              sessionId: qrSessionId,
              qr,
              controlToken
            });
          }
        },

        onConnected: async () => {
          if (qrSessionId) {
            const session = qrPairingSessions.get(qrSessionId);
            if (session) {
              session.status = "connected";
              session.qr = null;
              session.updatedAt = Date.now();
            }
          }
          if (controlToken) {
            const tokenHash = hashToken(controlToken);
            fs.mkdirSync(path.dirname(controlFile(phoneNumber)), { recursive: true });
            fs.writeFileSync(
              controlFile(phoneNumber),
              JSON.stringify({ tokenHash, createdAt: new Date().toISOString() }, null, 2),
              { mode: 0o600 }
            );
            await saveControlToken(phoneNumber, tokenHash);
          }

          console.log(
            `✅ Dashboard pairing completed for ${phoneNumber}`
          );
          sendPushToSession(phoneNumber, {
            title: "New device linked 🔐",
            body: "A WhatsApp linked-device session was confirmed for your SHADOW account.",
            url: "/", tag: "shadow-security-pairing"
          }, "security").catch(() => {});
        },

        onError: err => {
          if (qrSessionId) {
            const session = qrPairingSessions.get(qrSessionId);
            if (session) {
              session.status = "failed";
              session.error = err.message;
              session.qr = null;
              session.updatedAt = Date.now();
            }
          }
          console.error(
            `[DASHBOARD PAIR ERROR] ${phoneNumber}:`,
            err.message
          );

          if (!res.headersSent) {
            res.status(500).json({
              success: false,
              error: err.message
            });
          }
        }
      });

    } catch (err) {
      if (qrSessionId) {
        const session = qrPairingSessions.get(qrSessionId);
        if (session) {
          session.status = "failed";
          session.error = err.message;
          session.updatedAt = Date.now();
        }
      }
      if (!res.headersSent) {
        res.status(500).json({
          success: false,
          error: err.message
        });
      }
    }
  }
);

app.get("/api/pair/qr", (req, res) => {
  const sessionId = String(req.query.sessionId || "");
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) {
    return res.status(400).json({ success: false, error: "Invalid QR pairing session." });
  }
  const session = qrPairingSessions.get(sessionId);
  if (!session) {
    return res.status(404).json({ success: false, error: "QR pairing session expired. Generate a fresh QR code." });
  }
  return res.json({
    success: true,
    qr: session.qr,
    status: session.status,
    error: session.error,
    updatedAt: session.updatedAt
  });
});


// ======================================================
// SHADOW AI
// ======================================================
const SHADOW_AI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const aiRateLimits = new Map();
const AI_RATE_WINDOW = 15 * 60 * 1000;
const AI_RATE_LIMIT = 15;

function aiClientKey(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket.remoteAddress || "unknown";
}

function checkAiRateLimit(req) {
  const key = aiClientKey(req);
  const now = Date.now();
  const current = aiRateLimits.get(key);
  if (!current || now - current.startedAt >= AI_RATE_WINDOW) {
    aiRateLimits.set(key, { startedAt: now, count: 1 });
    return { allowed: true };
  }
  current.count += 1;
  return { allowed: current.count <= AI_RATE_LIMIT, retryAfter: Math.max(1, Math.ceil((AI_RATE_WINDOW - (now - current.startedAt)) / 1000)) };
}

const SHADOW_AI_GENERAL_PROMPT = `You are SHADOW AI, the friendly AI assistant inside the SHADOW-X-MD website. You can answer general questions, explain concepts, brainstorm, help with writing, and have natural conversations. Be clear, useful, warm, and concise. You may use light humour, but never sacrifice accuracy. If a question needs current information you cannot verify, say so rather than inventing facts.

You also know the official project facts: SHADOW-X-MD is a WhatsApp automation bot and dashboard. It was created and is published by CAHEZTECH. The dashboard supports pairing by WhatsApp pairing code or QR, bot settings, plugins, server monitoring, activity history, and SHADOW PULSE browser push notifications. The project is designed to help users connect and manage their WhatsApp bot.

Do not claim to have access to a user's WhatsApp messages, private pairing sessions, account tokens, server secrets, or personal data. Never ask users to share passwords, pairing codes, API keys, or access tokens. Do not claim to perform actions in the dashboard; guide the user instead.`;

const SHADOW_AI_EXPERT_PROMPT = `You are SHADOW AI, the official SHADOW-X-MD product expert and support guide. Answer questions about SHADOW-X-MD, pairing, QR codes, dashboard features, commands, troubleshooting, SHADOW PULSE, and CAHEZTECH.

Verified project facts:
- SHADOW-X-MD was created and is published by CAHEZTECH.
- Users can pair WhatsApp using a pairing code or QR code from the dashboard.
- To use a pairing code: enter the phone number with country code, generate the code, then in WhatsApp open Linked devices and choose Link with phone number instead.
- To use QR: generate the QR in the dashboard, then in WhatsApp open Linked devices and scan it.
- The dashboard includes Overview, Device pairing, Bot settings, Plugin manager, Server monitor, Activity log, Notifications, Features, and Documentation.
- SHADOW PULSE supports browser push notifications, bot status/security/update alerts, and funny inactivity reminders when push is enabled and supported.
- The .getlinks feature can collect group invite links and send them to the owner's personal DM when enabled; it has on/off/status controls.
- The .play command searches for and plays/downloads media using available providers.
- The bot can reconnect saved sessions after server restarts when the WhatsApp session remains valid. If WhatsApp revokes/logs out a session, the user must pair again.

Be honest about limits. Do not invent commands, features, pricing, uptime guarantees, or support contact details. If you are unsure whether a command exists or what its exact syntax is, say you cannot verify it and direct the user to the project's Documentation or command menu. Do not request or expose pairing codes, control tokens, API keys, WhatsApp messages, or other secrets. Never claim you can inspect or change a user's account. Keep replies friendly, practical, and step-by-step.`;

app.get("/api/ai/status", (req, res) => {
  res.set("Cache-Control", "no-store");
  const available = Boolean(process.env.GEMINI_API_KEY);
  res.json({ available, model: available ? SHADOW_AI_MODEL : null, provider: available ? "Google Gemini" : null });
});

app.post("/api/ai/chat", async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(503).json({ error: "SHADOW AI is being prepared. Please try again soon." });
  }
  const limit = checkAiRateLimit(req);
  if (!limit.allowed) {
    res.set("Retry-After", String(limit.retryAfter));
    return res.status(429).json({ error: "You've sent quite a few messages. Please wait a little before chatting again." });
  }

  const body = req.body || {};
  const mode = body.mode === "shadow" ? "shadow" : "general";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const history = Array.isArray(body.history) ? body.history.slice(-12) : [];
  if (!message || message.length > 1500) {
    return res.status(400).json({ error: "Please enter a message between 1 and 1,500 characters." });
  }

  const safeHistory = [];
  let historyChars = 0;
  for (const item of history) {
    if (!item || !["user", "assistant"].includes(item.role) || typeof item.content !== "string") continue;
    const content = item.content.trim().slice(0, 1200);
    if (!content) continue;
    historyChars += content.length;
    if (historyChars > 8000) break;
    safeHistory.push({ role: item.role === "assistant" ? "model" : "user", parts: [{ text: content }] });
  }

  try {
    const systemPrompt = mode === "shadow" ? SHADOW_AI_EXPERT_PROMPT : SHADOW_AI_GENERAL_PROMPT;
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(SHADOW_AI_MODEL) + ":generateContent?key=" + encodeURIComponent(apiKey),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [...safeHistory, { role: "user", parts: [{ text: message }] }],
          generationConfig: { temperature: 0.7, maxOutputTokens: 700 }
        }),
        signal: AbortSignal.timeout(30000)
      }
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const providerCode = data?.error?.status || data?.error?.code || "provider_error";
      console.error("[SHADOW AI] Gemini request failed:", response.status, providerCode);
      if (response.status === 429 || providerCode === "RESOURCE_EXHAUSTED") {
        return res.status(503).json({ error: "SHADOW AI has reached its temporary free-tier limit. Please try again later." });
      }
      if (response.status === 400 || response.status === 403) {
        return res.status(502).json({ error: "SHADOW AI could not use the Gemini configuration. Please check the server's Gemini API key and model settings." });
      }
      return res.status(502).json({ error: "SHADOW AI couldn't complete that reply. Please try again." });
    }
    const reply = (data?.candidates?.[0]?.content?.parts || [])
      .map(part => typeof part.text === "string" ? part.text : "")
      .join("")
      .trim();
    if (!reply) return res.status(502).json({ error: "SHADOW AI returned an empty reply. Please try again." });
    return res.json({ success: true, reply, mode });
  } catch (error) {
    console.error("[SHADOW AI] Gemini request failed:", error.name || "Error");
    const timedOut = error.name === "TimeoutError" || error.name === "AbortError";
    return res.status(504).json({ error: timedOut ? "SHADOW AI took too long to respond. Please try again." : "SHADOW AI is temporarily unavailable. Please try again." });
  }
});

app.get("/api/push/config", (req, res) => {
  res.json({ enabled: pushConfigured, publicKey: pushConfigured ? PUSH_PUBLIC_KEY : null });
});
app.get("/api/push/welcome", async (req, res) => {
  const phone = req.query.phoneNumber;
  if (!validPhone(phone)) return res.status(400).json({ error: "Invalid number format." });
  if (!authorized(req, phone)) return res.status(403).json({ error: "Unauthorized." });
  try {
    let choice = await getPulseWelcomeChoice(phone);
    const subscriptions = await getPushSubscriptions(phone);
    if (!choice && subscriptions.length) {
      choice = "enabled";
      await setPulseWelcomeChoice(phone, choice);
    }
    res.json({ success: true, choice });
  } catch (error) {
    console.error("[SHADOW PULSE] Welcome state lookup failed:", error.message);
    res.status(500).json({ error: "Could not load SHADOW PULSE welcome state." });
  }
});
app.post("/api/push/welcome", async (req, res) => {
  const { phoneNumber, choice } = req.body || {};
  if (!validPhone(phoneNumber) || !["later", "enabled"].includes(choice)) return res.status(400).json({ error: "Invalid welcome choice." });
  if (!authorized(req, phoneNumber)) return res.status(403).json({ error: "Unauthorized." });
  try {
    await setPulseWelcomeChoice(phoneNumber, choice);
    res.json({ success: true, choice });
  } catch (error) {
    console.error("[SHADOW PULSE] Welcome state save failed:", error.message);
    res.status(500).json({ error: "Could not save SHADOW PULSE welcome choice." });
  }
});

app.get("/api/push/settings", async (req, res) => {
  const phone = req.query.phoneNumber;
  if (!validPhone(phone)) return res.status(400).json({ error: "Invalid number format." });
  if (!authorized(req, phone)) return res.status(403).json({ error: "Unauthorized." });
  try {
    const subscriptions = await getPushSubscriptions(phone);
    res.json({ enabled: pushConfigured, subscribed: subscriptions.length > 0, subscriptionCount: subscriptions.length, preferences: subscriptions[0]?.preferences || DEFAULT_PUSH_PREFERENCES });
  } catch (error) { res.status(500).json({ error: "Could not load push notification settings." }); }
});
app.post("/api/push/subscribe", async (req, res) => {
  const { phoneNumber, subscription, preferences } = req.body || {};
  if (!validPhone(phoneNumber) || !subscription || typeof subscription !== "object" || typeof subscription.endpoint !== "string" || !subscription.endpoint.startsWith("https://") || !subscription.keys || typeof subscription.keys.p256dh !== "string" || typeof subscription.keys.auth !== "string") return res.status(400).json({ error: "A valid browser push subscription is required." });
  if (!authorized(req, phoneNumber)) return res.status(403).json({ error: "Unauthorized." });
  if (!pushConfigured) return res.status(503).json({ error: "Push notifications are not configured on the server yet." });
  const clean = { ...DEFAULT_PUSH_PREFERENCES };
  if (preferences && typeof preferences === "object") for (const key of Object.keys(clean)) if (typeof preferences[key] === "boolean") clean[key] = preferences[key];
  try { await savePushSubscription(phoneNumber, subscription, clean); res.json({ success: true, subscribed: true }); }
  catch (error) { console.error("[SHADOW PULSE] Subscription save failed:", error.message); res.status(500).json({ error: "Could not save this notification subscription." }); }
});
app.post("/api/push/preferences", async (req, res) => {
  const { phoneNumber, preferences } = req.body || {};
  if (!validPhone(phoneNumber) || !preferences || typeof preferences !== "object" || Array.isArray(preferences)) return res.status(400).json({ error: "Invalid notification preferences." });
  if (!authorized(req, phoneNumber)) return res.status(403).json({ error: "Unauthorized." });
  const clean = { ...DEFAULT_PUSH_PREFERENCES };
  for (const key of Object.keys(clean)) if (typeof preferences[key] === "boolean") clean[key] = preferences[key];
  try { await updatePushPreferences(phoneNumber, clean); res.json({ success: true, preferences: clean }); }
  catch (error) { res.status(500).json({ error: "Could not save notification preferences." }); }
});
app.post("/api/push/seen", async (req, res) => {
  const { phoneNumber } = req.body || {};
  if (!validPhone(phoneNumber)) return res.status(400).json({ error: "Invalid number format." });
  if (!authorized(req, phoneNumber)) return res.status(403).json({ error: "Unauthorized." });
  try { await updatePushSeen(phoneNumber); res.json({ success: true }); }
  catch (error) { res.status(500).json({ error: "Could not update activity." }); }
});
app.post("/api/push/unsubscribe", async (req, res) => {
  const { phoneNumber, endpoint } = req.body || {};
  if (!validPhone(phoneNumber) || typeof endpoint !== "string") return res.status(400).json({ error: "Invalid unsubscribe request." });
  if (!authorized(req, phoneNumber)) return res.status(403).json({ error: "Unauthorized." });
  try { await deletePushSubscription(phoneNumber, endpoint); res.json({ success: true, subscribed: false }); }
  catch (error) { res.status(500).json({ error: "Could not disable push notifications." }); }
});
app.post("/api/push/test", async (req, res) => {
  const { phoneNumber } = req.body || {};
  if (!validPhone(phoneNumber)) return res.status(400).json({ error: "Invalid number format." });
  if (!authorized(req, phoneNumber)) return res.status(403).json({ error: "Unauthorized." });
  if (!pushConfigured) return res.status(503).json({ error: "Push notifications are not configured on the server yet." });
  try {
    const subscriptions = await getPushSubscriptions(phoneNumber);
    if (!subscriptions.length) return res.status(404).json({ error: "Enable push notifications on this browser first." });
    const delivery = await sendPushToSession(phoneNumber, { title: "SHADOW PULSE test ⚡", body: "It works! SHADOW can reach you while the dashboard is closed.", url: "/", tag: "shadow-pulse-test" }, "test");
    if (delivery.sent < 1) {
      console.warn("[SHADOW PULSE] Test did not reach a push provider:", JSON.stringify(delivery));
      return res.status(502).json({
        success: false,
        error: delivery.attempted === 0
          ? "No saved push subscription was found for this account. Disable and re-enable notifications on this browser."
          : "The push provider rejected the notification. Please re-enable notifications on this browser.",
        delivery
      });
    }
    res.json({ success: true, delivery });
  } catch (error) { res.status(500).json({ error: "Could not send a test notification." }); }
});
// ======================================================
// DASHBOARD DISCONNECT
// ======================================================

app.post("/api/disconnect", async (req, res) => {
  const { phoneNumber } = req.body || {};

  if (!validPhone(phoneNumber)) {
    return res.status(400).json({
      success: false,
      error: "Invalid number format."
    });
  }

  if (!authorized(req, phoneNumber)) {
    return res.status(403).json({
      success: false,
      error: "Unauthorized. Pair this account from this browser first."
    });
  }

  try {
    clearReconnectTimer(phoneNumber);

    const pairingSocket = pairingSockets.get(phoneNumber);

    if (pairingSocket) {
      pairingSockets.delete(phoneNumber);

      try {
        pairingSocket.end(undefined);
      } catch {}
    }

    const sock = activeSockets.get(phoneNumber);

    if (sock) {
      sock._manualDisconnect = true;
      activeSockets.delete(phoneNumber);

      try {
        await sock.logout();
      } catch {}

      try {
        sock.end(undefined);
      } catch {}
    }

    const sessionPath = path.join(
      sessionsDir,
      phoneNumber
    );

    if (fs.existsSync(sessionPath)) {
      fs.rmSync(sessionPath, {
        recursive: true,
        force: true
      });
    }

    await deleteSession(phoneNumber);
    settingsCache.delete(phoneNumber);
    tenant.forget(phoneNumber);

    res.json({
      success: true,
      message: "Bot disconnected and session deleted."
    });

  } catch (err) {
    res.status(500).json({
      success: false,
      error: "Could not disconnect this account."
    });
  }
});

// ======================================================
// DASHBOARD SETTINGS - GET
// ======================================================

app.get("/api/settings", async (req, res) => {
  const phoneNumber = req.query.phoneNumber;
  if (!validPhone(phoneNumber)) return res.status(400).json({ error: "Invalid number format." });
  if (!authorized(req, phoneNumber)) return res.status(403).json({ error: "Unauthorized." });
  const cached = cacheGet(phoneNumber);
  if (cached) return res.json(cached);
  try {
    const saved = await getSessionSettings(phoneNumber) || { autoread:false, autotyping:false, autorecording:false, antidelete:false, antiedit:false, antilink:false, autoreact:false, chreact:{ enabled:false, emojis:["💬"] }, prefix:"." };
    cacheSet(phoneNumber, saved);
    return res.json(saved);
  } catch (err) {
    return res.status(500).json({ error: "Could not read settings." });
  }
});

app.post("/api/settings", async (req, res) => {
  const { phoneNumber, settings } = req.body || {};

  if (
    !validPhone(phoneNumber) ||
    !settings ||
    typeof settings !== "object" ||
    Array.isArray(settings)
  ) {
    return res.status(400).json({
      success: false,
      error: "Invalid settings request."
    });
  }

  if (!authorized(req, phoneNumber)) {
    return res.status(403).json({
      success: false,
      error: "Unauthorized."
    });
  }

  const allowed = [
    "autoread",
    "autotyping",
    "autorecording",
    "autoreact",
    "antidelete",
    "antiedit",
    "antilink",
    "chreact",
    "prefix"
  ];

  const cleanSettings = {};

  for (const key of allowed) {
    if (
      Object.prototype.hasOwnProperty.call(settings, key)
    ) {
      cleanSettings[key] = settings[key];
    }
  }

  const dir = path.join(sessionsDir, phoneNumber);

  fs.mkdirSync(dir, { recursive: true });

  try {
    // Merge persisted settings so dashboard changes survive restarts
    const previous = await getSessionSettings(phoneNumber) || readSettingsFile(phoneNumber);

    const merged = {
      ...previous,
      ...cleanSettings
    };

    if (
      cleanSettings.chreact &&
      typeof cleanSettings.chreact === "object"
    ) {
      merged.chreact = {
        ...(previous.chreact || {}),
        ...cleanSettings.chreact
      };
    }

    await saveSessionSettings(phoneNumber, merged);
    tenant.write({ user: { id: `${phoneNumber}@s.whatsapp.net` } }, "settings.json", merged);

    // Drop the cache so the new values load right away
    settingsCache.delete(phoneNumber);

    res.json({
      success: true
    });

  } catch {
    res.status(500).json({
      success: false,
      error: "Could not save settings."
    });
  }
});

// ======================================================
// SERVER STARTUP
// ======================================================

(async () => {
  try {
    console.log("🚀 Starting SHADOW X MD Server...");
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for PostgreSQL sessions.");

    baileys = await import("@whiskeysockets/baileys");

    const PORT =
      process.env.PORT ||
      process.env.SERVER_PORT ||
      3000;

    app.listen(PORT, async () => {
      console.log(
        `🌐 Internal API running on port ${PORT}`
      );

      // Optional Ngrok tunnel for external development access.
      // Render and other hosts already provide a public HTTPS URL.
      if (NGROK_AUTHTOKEN) {
        try {
          const ngrok = require("@ngrok/ngrok");
          const options = { addr: PORT, authtoken: NGROK_AUTHTOKEN };
          if (NGROK_DOMAIN) options.domain = NGROK_DOMAIN;
          const listener = await ngrok.forward(options);
          console.log(`🚇 Ngrok Tunnel Active: ${listener.url()}`);
        } catch (err) {
          console.log("⚠️ Ngrok unavailable:", err.message);
        }
      } else {
        console.log("ℹ️ Ngrok disabled; using the host's public URL.");
      }

      // RESTORE SAVED POSTGRESQL SESSIONS
      try {
        const sessions = (await getAllSavedSessions()).filter(phone => /^\d{10,15}$/.test(phone));
        console.log(`📂 Found ${sessions.length} PostgreSQL session(s) (cap: ${MAX_SESSIONS}):`, sessions.join(", "));
        for (const phone of sessions.slice(0, MAX_SESSIONS)) {
          await startBot(phone);
          await delay(3000);
        }
      } catch (err) {
        console.log("❌ Error loading PostgreSQL sessions:", err.message);
      }

      // SHADOW PULSE reads persisted activity so reminders survive process restarts.
      setTimeout(() => runInactivityPushSweep(), 15000).unref?.();
      setInterval(() => runInactivityPushSweep(), 15 * 60 * 1000);

      // INTERNAL HEALTH CHECK

      setInterval(() => {
        require("http")
          .get(`http://localhost:${PORT}/api/health`, () => {})
          .on("error", () => {});
      }, 10 * 60 * 1000);

      // MEMORY MONITOR

      setInterval(() => {
        const mem = process.memoryUsage();

        const heap = (
          mem.heapUsed / 1024 / 1024
        ).toFixed(1);

        const rss = (
          mem.rss / 1024 / 1024
        ).toFixed(1);

        const external = (
          mem.external / 1024 / 1024
        ).toFixed(1);

        console.log(
          `📊 Memory | RSS: ${rss} MB | ` +
          `Heap: ${heap} MB | ` +
          `External: ${external} MB | ` +
          `Active: ${activeSockets.size}/${MAX_SESSIONS} | ` +
          `Pairing: ${pairingSockets.size}`
        );

        if (mem.rss > 260 * 1024 * 1024) {
          console.log(
            "⚠️ RSS memory is above 260 MB. Check the hosting memory limit."
          );
        }
      }, 60000);
    });

  } catch (err) {
    console.error(
      "❌ FATAL STARTUP ERROR:",
      err?.stack || err
    );

    process.exitCode = 1;
  }
})();
