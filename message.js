// SHADOW X MD - MESSAGE HANDLER (STABLE FULL FEATURES)
const fs = require("fs");
const path = require("path");
const config = require("./settings/config");
const tenant = require("./library/tenant");

const clean = (jid) => { if (!jid) return ""; try { return jid.toString().replace(/[^0-9]/g, ""); } catch { return ""; } };

// ======================================================
// GROUP ADMIN LOOKUP (cached for 60s, admins only)
// ======================================================
const adminCache = new Map();

async function getAdmins(sock, chatId) {
    const botKey = String(sock.user?.id || "").split(/[:@]/)[0];
    const key = botKey + ":" + chatId;
    const hit = adminCache.get(key);
    if (hit && Date.now() - hit.t < 60000) return hit.data;

    const md = await sock.groupMetadata(chatId);
    const data = (md.participants || []).filter(p => p.admin === "admin" || p.admin === "superadmin");

    adminCache.set(key, { t: Date.now(), data });
    if (adminCache.size > 100) adminCache.delete(adminCache.keys().next().value);
    return data;
}

async function checkAdmin(sock, chatId, senderId, botId) {
    try {
        const participants = await getAdmins(sock, chatId);
        const senderBase = senderId.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        const botBase = botId.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        let isSenderAdmin = false;
        let isBotAdmin = false;

        for (const p of participants) {
            const pIds = [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean);
            let isSenderMatch = false;
            let isBotMatch = false;
            for (const pId of pIds) {
                const pBase = pId.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                if (pId === senderId || pBase === senderBase) isSenderMatch = true;
                if (pId === botId || pBase === botBase) isBotMatch = true;
            }
            const isAdmin = (p.admin === 'admin' || p.admin === 'superadmin');
            if (isSenderMatch && isAdmin) isSenderAdmin = true;
            if (isBotMatch && isAdmin) isBotAdmin = true;
        }
        return { isSenderAdmin, isBotAdmin };
    } catch (e) {
        return { isSenderAdmin: false, isBotAdmin: false };
    }
}

const isUserBanned = (sender, sock) => {
    try { const b = tenant.read(sock, 'banned.json', {}); return !!b[clean(sender)]; } catch { return false; }
};
function isTempOwnerBase(sender, sock) {
    try {
        const o = tenant.read(sock, 'owners.json', { tempOwners: [] });
        const senderBase = clean(sender.split('@')[0].split(':')[0]);
        return (o.tempOwners || []).includes(senderBase);
    } catch { return false; }
}
const loadGlobalBadWords = (sock) => { try { return tenant.read(sock, 'badwords_global.json', []); } catch { return []; } };
const getGroupBW = (chatId, sock) => { try { const d = tenant.read(sock, 'badwords.json', {}); return d[chatId] || { enabled: false, words: [] }; } catch { return { enabled: false, words: [] }; } };
const containsBadWord = (text, chatId, sock) => {
    const cfg = getGroupBW(chatId, sock); if (!cfg.enabled) return false;
    const all = [...loadGlobalBadWords(sock), ...(cfg.words || [])];
    return all.some(w => text.toLowerCase().includes(w.toLowerCase()));
};

const containsLink = (text) => /https?:\/\/[^\s]+|wa\.me\/[^\s]+|chat\.whatsapp\.com\/[^\s]+/gi.test(text);

const getGroupSettings = (chatId, sock) => { try { return tenant.read(sock, 'groupSettings.json', {})[chatId] || {}; } catch { return {}; } };
const getGlobalSettings = (sock) => { try { return tenant.read(sock, 'settings.json', {}); } catch { return {}; } };
const setGlobalSettings = (sock, newGlobal) => { try { tenant.write(sock, 'settings.json', newGlobal); } catch {} };
const getGlobalMode = (sock) => getGlobalSettings(sock).mode || 'public';

// ======================================================
// SESSION SETTINGS FILE (cached for 5s)
// ======================================================
const sessCache = new Map();

function readSessionSettings(sock) {
    const botNum = tenant.phoneOf(sock);
    const hit = sessCache.get(botNum);
    if (hit && Date.now() - hit.t < 5000) return hit.v;

    const value = tenant.read(sock, 'settings.json', {});
    sessCache.set(botNum, { t: Date.now(), v: value });
    return value;
}

const saveSessionSetting = (sock, key, value) => {
    try {
        const settings = tenant.read(sock, 'settings.json', {});
        settings[key] = value;
        tenant.write(sock, 'settings.json', settings);
        const botNum = tenant.phoneOf(sock);
        sessCache.set(botNum, { t: Date.now(), v: settings });
        return true;
    } catch (e) {
        console.log("Save error:", e.message);
        return false;
    }
};

// ======================================================
// COMMAND LOADING
// ======================================================
const commands = [];
const loadCommands = (dir) => {
    if (!fs.existsSync(dir)) return;
    const files = fs.readdirSync(dir);
    for (let f of files) {
        const fp = path.join(dir, f);
        if (fs.lstatSync(fp).isDirectory()) loadCommands(fp);
        else if (f.endsWith(".js")) {
            try { delete require.cache[require.resolve(fp)]; const c = require(fp); if (Array.isArray(c)) commands.push(...c); else if (c.command) commands.push(c); } catch (e) { console.log(`❌ Load fail ${f}:`, e.message); }
        }
    }
};
loadCommands(path.join(__dirname, "plugins"));

const commandNames = new Set(commands.map(c => String(c.command || '').toLowerCase()).filter(Boolean));
const aliasNames = new Set(commands.flatMap(c => Array.isArray(c.aliases) ? c.aliases : []).map(a => String(a).toLowerCase()));
const duplicateNames = [...commandNames].filter(name => commands.filter(c => String(c.command || '').toLowerCase() === name).length > 1);
console.log(`[COMMANDS] Registered ${commands.length} command handlers, ${commandNames.size} primary names and ${aliasNames.size} aliases.`);
if (duplicateNames.length) console.warn('[COMMANDS] Duplicate primary names:', duplicateNames.join(', '));

// Plugins can add an onMessage(sock, m, helpers) function to a command to look at every group message
// (used by .antistatusgroupmention). It runs before the "is this a command?" check.
const hooks = commands.filter(c => typeof c.onMessage === 'function');

// Plugins can add an onListReply(sock, m, helpers) function to a command to handle
// taps on a native list menu (works in DMs and groups; return true once handled).
const listReplyHooks = commands.filter(c => typeof c.onListReply === 'function');

const games = { tictactoe:{}, guess:{}, quiz:{}, riddle:{} };

// ======================================================
// SECURITY: commands only the MAIN owner may run.
// (Every paired account counts as "owner" of its own session, but these
// commands act on the whole shared process, so they are restricted.)
// ======================================================
const MAIN_ONLY = new Set([
    "eval", "restart", "shutdown", "update",
    "clearsession", "cleartmp", "deljunk", "disk",
    "sudo", "addowner", "delowner"
]);

// ======================================================
// HEAVY TASK QUEUE: downloads / ffmpeg / image tools run one at a time
// across ALL sessions so memory spikes can't stack up.
// ======================================================
const HEAVY = new Set([
    // Only commands that were reviewed. Add more names here once a plugin has been checked.
    "play", "video", "tiktok", "fb", "ig", "pin", "shazam", "apk"
]);

let heavyPending = 0;          // running + waiting
let heavyActive = 0;           // running right now
const heavyWaiters = [];
const HEAVY_LIMIT = 2;         // how many heavy commands may run at the same time
const HEAVY_TIMEOUT = 120000;  // a stuck job frees its slot after 2 minutes

async function runHeavy(job) {
    if (heavyActive >= HEAVY_LIMIT) {
        // wait for a slot; the finishing job hands its slot straight to us
        await new Promise(resolve => heavyWaiters.push(resolve));
    } else {
        heavyActive++;
    }

    let timer;

    try {
        return await Promise.race([
            job(),
            new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("Task timed out")), HEAVY_TIMEOUT); })
        ]);
    } finally {
        clearTimeout(timer);
        const next = heavyWaiters.shift();
        if (next) next();      // give the slot to the next waiting command
        else heavyActive--;    // nobody waiting: free the slot
    }
}

const deny = {
    owner: "😂 Only the bot owner can do that.",
    admin: "🚫 Only admins can use this.",
    group: "👥 This only works in groups.",
    botAdmin: "🤖 I need admin powers.",
    banned: "🚫 You're banned from using the bot.",
    private: "🔒 This command only works in private chat.",
    ownerPrivateReminder: "⚠️ For security, owner commands are best used in private chat."
};

const reacts = ["😂","❤️","🔥","👍","🎉","🤔","😮","💯","👀","🥳","⚡","😎"];
async function reactRandom(sock, msg) { try { const e = reacts[Math.floor(Math.random()*reacts.length)]; await sock.sendMessage(msg.key.remoteJid, { react:{ text:e, key:msg.key } }); } catch {} }

module.exports = async (sock, m) => {
    try {
        const contextInfo = { forwardingScore:999, isForwarded:true };
        if (config.newsletter?.id) {
            const newsletterJid = config.newsletter.id.endsWith("@newsletter")
                ? config.newsletter.id
                : config.newsletter.id + "@newsletter";
            contextInfo.forwardedNewsletterMessageInfo = {
                newsletterJid,
                newsletterName: config.newsletter.name || "SHADOW X MD"
            };
        }

        const reply = async (text, extra={}) => {
            try { return await sock.sendMessage(m.chat, { text, contextInfo, ...extra }, { quoted: m }); }
            catch (e) {
                try { return await sock.sendMessage(m.chat, { text, ...extra }, { quoted: m }); } catch (e2) { console.log("Reply error:", e2.message); }
            }
        };

        const send = async (data) => {
            try { return await sock.sendMessage(m.chat, { ...data, contextInfo }, { quoted: m }); }
            catch (e) {
                try { return await sock.sendMessage(m.chat, data, { quoted: m }); } catch(e2) { console.log("Send error:", e2.message); }
            }
        };

        // 📋 Native list-menu tap (works in DMs and groups, skipped for banned users)
        if (m.mtype === 'listResponseMessage' && !isUserBanned(m.sender, sock)) {
            for (const hook of listReplyHooks) {
                try { if (await hook.onListReply(sock, m, { reply, send })) return; } catch (e) { console.log('[LIST REPLY]', e.message); }
            }
        }

        const botNum = sock.user.id.split('@')[0].split(':')[0];
        const senderNum = clean(m.sender.split('@')[0].split(':')[0]);

        // WhatsApp may identify a sender with a Linked ID (@lid) instead of
        // their phone-number JID (@s.whatsapp.net). Resolve it before applying
        // per-session owner checks so private mode remains secure and usable.
        let ownerSender = m.sender;
        if (typeof m.sender === "string" && m.sender.endsWith("@lid")) {
            try {
                const pnJid = await sock.signalRepository?.lidMapping?.getPNForLID(m.sender);
                if (pnJid) ownerSender = pnJid;
            } catch (error) {
                console.log("[OWNER LID LOOKUP] Could not resolve sender ID:", error.message);
            }
        }
        m.isOwner = tenant.isAccountOwner(m.sender, sock) ||
            tenant.isAccountOwner(ownerSender, sock) ||
            isTempOwnerBase(m.sender, sock) ||
            isTempOwnerBase(ownerSender, sock);

        const gs = { autoread: false, autotyping: false, autorecording: false, autoreact: false, prefix: ".", ...readSessionSettings(sock) };

        // 🎯 GHOST MODE: skip read receipt when ghost is ON so sender stays at one tick
        if (gs.autoread && !sock._ghostMode && !m.viewOnce) { try { await sock.readMessages([m.key]); } catch {} }

        // 🎯 GHOST MODE: skip typing presence when ghost is ON to avoid leaking activity
        if (gs.autotyping && !sock._ghostMode) {
            try {
                await sock.presenceSubscribe(m.chat);
                await sock.sendPresenceUpdate("composing", m.chat);
                await new Promise(r => setTimeout(r, 1000));
            } catch(e){}
        }
        // 🎯 GHOST MODE: skip recording presence when ghost is ON to avoid leaking activity
        if (gs.autorecording && !sock._ghostMode) {
            try {
                await sock.presenceSubscribe(m.chat);
                await sock.sendPresenceUpdate("recording", m.chat);
                await new Promise(r => setTimeout(r, 1000));
            } catch(e){}
        }

        const prefix = m.prefix || config.prefix || ".";
        const rawTxt = m.text || "";

        if (gs.autoreact && !rawTxt.startsWith(prefix)) {
            const emojis = ["🔥", "😂", "😍", "😎", "🤖", "⚡", "💯", "👀", "🥶", "😈"];
            try { await sock.sendMessage(m.chat, { react: { text: emojis[Math.floor(Math.random() * emojis.length)], key: m.key } }); } catch {}
        }

        // Plugin hooks (group messages only; they return quickly when the message is not relevant)
        if (m.isGroup && hooks.length && !m.fromMe) {
            for (const h of hooks) {
                try { await h.onMessage(sock, m, { checkAdmin }); }
                catch (e) { console.log(`[HOOK ${h.command}]`, e.message); }
            }
        }

        if (!m.text) return;

        if (!m.text.startsWith(prefix)) {
            if (m.isGroup && m.text) {
                const gsets = getGroupSettings(m.chat, sock);

                if (containsBadWord(m.text, m.chat, sock)) {
                    // Admin status is normally only computed for commands; get it here (cached)
                    const st = await checkAdmin(sock, m.chat, m.sender, sock.user.id);
                    m.isAdmin = st.isSenderAdmin;
                    m.isBotAdmin = st.isBotAdmin;

                    if (m.isBotAdmin) try { await sock.sendMessage(m.chat, { delete: m.key }); } catch {}
                    await sock.sendMessage(m.chat, { text: `🤬 Watch your language, @${m.sender.split('@')[0]}!`, mentions:[m.sender] }, { quoted: m });
                    return;
                }

                if (gsets.antilink && containsLink(m.text)) {
                    const mode = gsets.antilinkMode || 'admins';
                    const action = gsets.antilinkAction || 'delete';

                    const st = await checkAdmin(sock, m.chat, m.sender, sock.user.id);
                    m.isAdmin = st.isSenderAdmin;
                    m.isBotAdmin = st.isBotAdmin;

                    let allowed = (mode === 'admins' && m.isAdmin) || (mode === 'owner' && m.isOwner);

                    if (!allowed) {
                        if (action === 'delete') {
                            if (m.isBotAdmin) try { await sock.sendMessage(m.chat, { delete: m.key }); } catch {}
                            await sock.sendMessage(m.chat, { text: `🔗 Links not allowed, @${m.sender.split('@')[0]}.`, mentions:[m.sender] }, { quoted: m });
                        } else if (action === 'warn') {
                            await sock.sendMessage(m.chat, { text: `⚠️ @${m.sender.split('@')[0]}, no links please.`, mentions:[m.sender] }, { quoted: m });
                        } else if (action === 'kick') {
                            if (m.isBotAdmin) try { await sock.groupParticipantsUpdate(m.chat, [m.sender], 'remove'); } catch {}
                        }
                        return;
                    }
                }
            }
            return;
        }

        const args = m.text.slice(prefix.length).trim().split(/ +/);
        const cmdName = args.shift().toLowerCase();
        const matchesCommand = c => c.command === cmdName || (c.aliases && c.aliases.includes(cmdName));
        // Prefer the owner-specific duplicate for owners; regular users get the public handler.
        const command = m.isOwner
            ? (commands.find(c => matchesCommand(c) && c.owner) || commands.find(matchesCommand))
            : (commands.find(c => matchesCommand(c) && !c.owner) || commands.find(matchesCommand));
        if (!command) return;

        // 🔒 Dangerous commands: main owner only
        if (MAIN_ONLY.has(command.command) && !tenant.isMainOwner(ownerSender)) return reply(deny.owner);

        const isOwner = m.isOwner;

        if (cmdName !== 'mode' && getGlobalMode(sock) === 'private' && !isOwner) return;

        // Reactions are cosmetic: never block command execution on a WhatsApp reaction send.
        reactRandom(sock, m).catch(() => {});

        if (cmdName !== 'unbanuser' && cmdName !== 'unban' && isUserBanned(m.sender, sock) && !isOwner)
            return reply(deny.banned);

        let isSenderAdmin = false;
        let isBotAdmin = false;

        if (m.isGroup) {
            const adminStatus = await checkAdmin(sock, m.chat, m.sender, sock.user.id);
            isSenderAdmin = adminStatus.isSenderAdmin;
            isBotAdmin = adminStatus.isBotAdmin;
            m.isAdmin = isSenderAdmin;
            m.isBotAdmin = isBotAdmin;
        }

        if (command.admin) {
            if (!isBotAdmin) return reply(deny.botAdmin);
            if (!isSenderAdmin && !isOwner) return reply(deny.admin);
        }

        const ctx = { args, reply, send, isOwner, isGroup: m.isGroup, isAdmin: isSenderAdmin, isBotAdmin: isBotAdmin, config, prefix };

        if (command.owner && !isOwner) return reply(deny.owner);
        if (command.owner && isOwner && m.isGroup) await reply(deny.ownerPrivateReminder);
        if (command.group === false && m.isGroup) return reply(deny.private);
        if (command.group && !m.isGroup) return reply(deny.group);

        const isHeavy = HEAVY.has(command.command) || (command.aliases || []).some(a => HEAVY.has(a));

        if (isHeavy) {
            if (heavyPending >= 15) return reply("⏳ I'm a bit busy right now, please try again in a moment.");
            if (heavyPending >= HEAVY_LIMIT) reply(`⏳ Queued, ${heavyPending - HEAVY_LIMIT + 1} download(s) ahead of you...`);
            heavyPending++;
            try {
                await runHeavy(() => command.execute(sock, m, ctx));
            } finally {
                heavyPending--;
            }
        } else {
            await command.execute(sock, m, ctx);
        }
    } catch (err) {
        console.log("🔥 HANDLER ERROR:", err);
        try { await sock.sendMessage(m.chat, { text: `🤖 Error: ${err.message}` }, { quoted: m }); } catch {}
    }
};

module.exports.games = games;
module.exports.commands = commands;   // lets the menu list the commands that are really loaded
