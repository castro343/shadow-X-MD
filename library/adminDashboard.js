// SHADOW-X-MD admin API. Credentials are supplied only through Render environment variables.
const crypto = require("crypto");

module.exports = function registerAdminRoutes(app, deps) {
  const sessions = new Map();
  const attempts = new Map();
  const SESSION_TTL = 8 * 60 * 60 * 1000;
  const ATTEMPT_WINDOW = 15 * 60 * 1000;
  const ATTEMPT_LIMIT = 8;
  const activity = [];
  const addActivity = (type, detail) => { activity.unshift({ type, detail: String(detail || ""), at: new Date().toISOString() }); if (activity.length > 100) activity.length = 100; };
  let controls = { maintenanceMode: false, pairingEnabled: true };
  app.locals.shadowAdminControls = () => ({ ...controls });
  app.locals.shadowAdminActivity = addActivity;

  const safeEqual = (left, right) => {
    const a = Buffer.from(String(left || ""));
    const b = Buffer.from(String(right || ""));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  function adminOnly(req, res, next) {
    const header = String(req.headers.authorization || "");
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    const record = sessions.get(token);
    if (!record || record.expiresAt <= Date.now()) {
      if (token) sessions.delete(token);
      return res.status(401).json({ success: false, error: "Admin authentication required." });
    }
    record.expiresAt = Date.now() + SESSION_TTL;
    next();
  }

  app.post("/api/admin/login", (req, res) => {
    const username = String(req.body?.username || "").trim();
    const password = String(req.body?.password || "");
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
    const now = Date.now();
    const recent = (attempts.get(ip) || []).filter(t => now - t < ATTEMPT_WINDOW);
    if (recent.length >= ATTEMPT_LIMIT) {
      res.set("Retry-After", String(Math.ceil((ATTEMPT_WINDOW - (now - recent[0])) / 1000)));
      return res.status(429).json({ success: false, error: "Too many login attempts. Please try again later." });
    }
    recent.push(now);
    attempts.set(ip, recent);

    const expectedUser = process.env.ADMIN_USERNAME || "";
    const expectedPassword = process.env.ADMIN_PASSWORD || "";
    if (!expectedUser || !expectedPassword) {
      return res.status(503).json({ success: false, error: "Admin access is not configured on the server yet." });
    }
    if (!safeEqual(username, expectedUser) || !safeEqual(password, expectedPassword)) {
      return res.status(401).json({ success: false, error: "Incorrect username or password." });
    }

    const token = crypto.randomBytes(48).toString("hex");
    sessions.set(token, { expiresAt: now + SESSION_TTL });
    addActivity("Admin login", "Administrator signed in.");
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, token, expiresIn: SESSION_TTL });
  });

  app.post("/api/admin/logout", adminOnly, (req, res) => {
    const token = String(req.headers.authorization || "").slice(7);
    sessions.delete(token);
    addActivity("Admin logout", "Administrator signed out.");
    res.json({ success: true });
  });

  app.get("/api/admin/controls", adminOnly, (req, res) => res.json({ success: true, controls }));

  app.post("/api/admin/controls", adminOnly, (req, res) => {
    const body = req.body || {};
    if (typeof body.maintenanceMode !== "boolean" || typeof body.pairingEnabled !== "boolean") return res.status(400).json({ success: false, error: "Both control values must be boolean." });
    controls = { maintenanceMode: body.maintenanceMode, pairingEnabled: body.pairingEnabled };
    addActivity("System controls updated", `Maintenance ${controls.maintenanceMode ? "enabled" : "disabled"}; new pairing ${controls.pairingEnabled ? "enabled" : "paused"}.`);
    res.json({ success: true, controls });
  });

  app.get("/api/admin/activity", adminOnly, (req, res) => res.json({ success: true, activity }));
  app.post("/api/admin/security/revoke-all", adminOnly, (req, res) => {
    const current = String(req.headers.authorization || "").slice(7);
    let revoked = 0;
    for (const key of sessions.keys()) if (key !== current) { sessions.delete(key); revoked++; }
    addActivity("Admin sessions revoked", `${revoked} other admin session(s) revoked.`);
    res.json({ success: true, revoked });
  });

  app.get("/api/admin/overview", adminOnly, async (req, res) => {
    try {
      const saved = await deps.getAllSavedSessions();
      const memory = process.memoryUsage();
      res.set("Cache-Control", "no-store");
      res.json({
        success: true,
        service: "SHADOW-X-MD",
        uptimeSeconds: Math.floor(process.uptime()),
        startedAt: deps.processStartedAt,
        maxSessions: deps.maxSessions,
        savedSessions: saved.length,
        connectedSessions: deps.activeSockets.size,
        pairingSessions: deps.pairingSockets.size,
        startingSessions: deps.startingSockets.size,
        reconnectingSessions: deps.reconnectTimers.size,
        commandCount: deps.getCommandCount(),
        lastCommandAt: deps.getLastCommandAt(),
        memoryMb: Math.round(memory.rss / 1024 / 1024),
        node: process.version,
        platform: process.platform
      });
    } catch (error) {
      res.status(500).json({ success: false, error: "Could not load server overview." });
    }
  });

  app.get("/api/admin/sessions", adminOnly, async (req, res) => {
    try {
      const saved = await deps.getAllSavedSessions();
      const phones = [...new Set([...saved, ...deps.activeSockets.keys(), ...deps.pairingSockets.keys()])];
      res.set("Cache-Control", "no-store");
      res.json({
        success: true,
        sessions: phones.map(phone => ({
          phoneNumber: phone,
          connected: deps.activeSockets.has(phone),
          pairing: deps.pairingSockets.has(phone),
          reconnecting: deps.reconnectTimers.has(phone),
          saved: saved.includes(phone)
        }))
      });
    } catch (error) {
      res.status(500).json({ success: false, error: "Could not load saved sessions." });
    }
  });

  app.post("/api/admin/sessions/refresh", adminOnly, async (req, res) => {
    const phone = String(req.body?.phoneNumber || "");
    if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ success: false, error: "Invalid phone number." });
    try {
      const saved = await deps.getAllSavedSessions();
      if (!saved.includes(phone)) return res.status(409).json({ success: false, error: "This bot has no saved WhatsApp session to refresh." });
      const sock = deps.activeSockets.get(phone);
      if (!sock) return res.status(409).json({ success: false, error: "This bot is no longer connected. Refresh is available for connected sessions only." });
      if (sock._adminRefreshInProgress) return res.status(409).json({ success: false, error: "A refresh is already in progress for this bot." });

      const timer = deps.reconnectTimers.get(phone);
      if (timer) { clearTimeout(timer); deps.reconnectTimers.delete(phone); }
      sock._adminRefreshInProgress = true;
      addActivity("Bot refresh requested", `Admin initiated a safe reconnect for +${phone}; saved session preserved.`);
      try {
        sock.end(new Error("Administrator requested a bot refresh."));
      } catch (error) {
        sock._adminRefreshInProgress = false;
        return res.status(500).json({ success: false, error: "Could not restart this bot connection." });
      }
      return res.status(202).json({ success: true, message: "Refresh started. The saved WhatsApp session has been preserved and the bot is reconnecting." });
    } catch (error) {
      return res.status(500).json({ success: false, error: "Could not refresh this bot session." });
    }
  });

  app.post("/api/admin/sessions/disconnect", adminOnly, async (req, res) => {
    const phone = String(req.body?.phoneNumber || "");
    if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ success: false, error: "Invalid phone number." });
    try {
      const timer = deps.reconnectTimers.get(phone);
      if (timer) { clearTimeout(timer); deps.reconnectTimers.delete(phone); }
      const pairing = deps.pairingSockets.get(phone);
      if (pairing) {
        deps.pairingSockets.delete(phone);
        try { pairing.end(undefined); } catch {}
      }
      const sock = deps.activeSockets.get(phone);
      if (sock) {
        sock._manualDisconnect = true;
        deps.activeSockets.delete(phone);
        try { await sock.logout(); } catch {}
        try { sock.end(undefined); } catch {}
      }
      const sessionPath = deps.path.join(deps.sessionsDir, phone);
      if (deps.fs.existsSync(sessionPath)) deps.fs.rmSync(sessionPath, { recursive: true, force: true });
      await deps.deleteSession(phone);
      addActivity("WhatsApp session removed", `Session +${phone} disconnected and deleted.`);
      deps.settingsCache.delete(phone);
      deps.tenant.forget(phone);
      res.json({ success: true, message: "Session disconnected and removed." });
    } catch (error) {
      res.status(500).json({ success: false, error: "Could not disconnect this session." });
    }
  });
};
