// © 2026 Alpha - GENERAL COMMANDS (FULL SYNCHRONIZED MENU)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parsePhoneNumber } = require('awesome-phonenumber');
const config = require("../../settings/config");
const tenant = require("../../library/tenant");
const packageInfo = require("../../package.json");

const R = (arr) => arr[Math.floor(Math.random() * arr.length)];

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });

function runtime(seconds) {
    seconds = Number(seconds);
    const d = Math.floor(seconds / (3600 * 24));
    const h = Math.floor(seconds % (3600 * 24) / 3600);
    const m = Math.floor(seconds % 3600 / 60);
    const s = Math.floor(seconds % 60);
    return `${d}d ${h}h ${m}m ${s}s`;
}

// ======================================================
// MENU IMAGE: download/read once, then reuse the Buffer
// ======================================================
let menuImg = null;

async function getMenuImg() {
    if (menuImg) return menuImg;

    const src = config.thumbUrl;
    let buf;

    if (/^https?:\/\//i.test(src)) {
        const res = await fetch(src);
        if (!res.ok) throw new Error(`Menu image HTTP ${res.status}`);
        buf = Buffer.from(await res.arrayBuffer());
    } else {
        buf = fs.readFileSync(src);
    }

    // Only keep it in memory if it is reasonably small
    if (buf.length < 300 * 1024) menuImg = buf;
    return buf;
}

// ======================================================
// COUNTRY DETECTION
// ======================================================
const getCountry = async (m, sock) => {
    try {
        // Baileys 7 puts the real phone JID in these fields when the sender is a LID
        let jid = m.key?.participantAlt || m.key?.remoteJidAlt || m.sender;
        let num = jid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');

        // Rare fallback: only fetch group metadata if we still only have a LID
        if ((jid.includes('@lid') || num.length < 9) && m.isGroup) {
            const md = await sock.groupMetadata(m.chat);
            const p = md.participants.find(x => x.id === m.sender || x.lid === m.sender);
            const real = p?.phoneNumber || (p?.jid && !p.jid.includes('@lid') ? p.jid : '');
            if (real) num = real.split('@')[0].replace(/[^0-9]/g, '');
        }

        if (num.length < 9) return "Unknown 🌍";

        const pn = parsePhoneNumber('+' + num);
        if (!pn.valid || !pn.regionCode) return "Unknown 🌍";

        const flag = pn.regionCode.replace(/./g, c =>
            String.fromCodePoint(c.charCodeAt(0) + 127397)
        );

        return `${regionNames.of(pn.regionCode)} ${flag}`;
    } catch (e) {
        return "Unknown 🌍";
    }
};

// ======================================================
// MENU SECTIONS
// Move a command to another category by moving its name between these lists.
//  - Commands that do not exist (plugin missing or not loaded) are hidden automatically.
//  - Commands that DO exist but are not listed here show up under "MORE COMMANDS".
//  - A name only appears once (the first section that lists it wins).
// ======================================================
const SECTIONS = [
  { title: '01 / CORE SYSTEM', cat: ['general', 'main'], cmds: ['menu', 'ping', 'alive', 'info', 'owner', 'repo', 'pair'] },

  { title: '02 / ROOT ACCESS', cat: ['owner'], cmds: ['update', 'restart', 'shutdown', 'eval', 'bc', 'join', 'leave', 'block', 'unblock', 'blocklist', 'pm', 'addowner', 'delowner', 'owners', 'getchannel', 'anticall', 'poststatus', 'cleartmp', 'clearsession', 'sudo', 'clear', 'tostatus', 'toviewonce', 'autobio', 'channel', 'disk', 'deljunk'] },

  { title: '03 / GROUP CONTROL', cat: ['group'], cmds: ['tagall', 'kick', 'add', 'promote', 'demote', 'mute', 'unmute', 'hidetag', 'groupinfo', 'grouplink', 'getlink', 'revokelink', 'welcome on/off', 'goodbye on/off', 'antilink', 'antidemote', 'antisticker', 'antitag', 'antiforeign', 'antibot', 'antigroupmention', 'antistatusgroupmention', 'poll', 'listadmin', 'tagadmin', 'vcf', 'promoteall', 'demoteall', 'kickinactive', 'approveall', 'approve', 'disapproveall', 'invite', 'gcstatus', 'getname', 'getdeskgc', 'getppgc', 'setppgc', 'listactive', 'listinactive', 'totalmembers', 'addcode', 'delcode', 'listcode', 'removes', 'mediatag', 'ban', 'unban', 'banlist'] },

  { title: '04 / PERSONAL SETTINGS', cat: ['setting'], cmds: ['mode', 'autoread', 'autotyping', 'autorecording', 'autoreact', 'autostatus', 'antiblock', 'ghost', 'antiedit', 'antidelete', 'autoreply', 'autosticker', 'autovoice', 'dmblocker', 'antispam', 'chatbot', 'autosavestatus', 'lastseen', 'ppprivacy', 'readreceipts'] },

  { title: '05 / MEDIA EXTRACTION', cat: ['download'], cmds: ['play', 'video', 'tiktok', 'instagram', 'facebook', 'pindl', 'spotify', 'mediafire', 'gitclone', 'apk', 'ringtone', 'wallpaper', 'img', 'shazam', 'yts', 'ytpost', 'gdrive', 'movie'] },

  { title: '06 / TOOLKIT', cat: ['tool'], cmds: ['calc', 'qr', 'tts', 'time', 'sticker', 'toimg', 'getpp', 'getpp2', 'setpp', 'getid', 'translate', 'weather', 'lyrics', 'removebg', 'tomp3', 'vv', 'vv2', 'url', 'take', 'steal', 'blur', 'attp', 'ttp', 'ss', 'stickertelegram', 'imgscan', 'tovideo', 'toptt', 'topdf', 'smeme', 'wasted', 'font', 'webzip', 'botip', 'debugid'] },

  { title: '07 / QUICK UTILITIES', cat: ['utilit'], cmds: ['save', 'delete', 'hack', 'tinyurl', 'fliptext', 'genpass', 'device', 'browse', 'fancy', 'carbon', 'obfuscate', 'tozip', 'readmore', 'ngldm'] },

  { title: '08 / INTELLIGENCE LAB', cat: ['ai', 'imagegen'], cmds: ['gpt', 'gemini', 'blackbox', 'deepseek', 'copilot', 'claude', 'perplexity', 'venice', 'dalle', 'flux', 'imagine', 'animagine', 'dreamshaper', 'pony', 'pixar', 'cartoon', 'seedream', 'toghibili'] },

  { title: '09 / DISCOVERY', cat: ['search'], cmds: ['gsmarena', 'google', 'bing', 'livewallpapers', 'imdb', 'define', 'wiki'] },

  { title: '10 / KNOWLEDGE', cat: ['info'], cmds: ['news', 'countryinfo', 'check', 'bible', 'quran', 'inspect', 'webcrawl'] },

  { title: '11 / VISUAL EFFECTS', cat: ['photo', 'effect', 'imageedit'], cmds: ['zombie', 'figure', 'underground', 'oldage', 'turky', 'train', 'streetwear', 'tatoo', 'satan', 'sdm', 'spirit', 'toroblox', 'mirror', 'partner', 'bf', 'gf', 'polaroid', 'punk', 'piramid', 'peci', 'island', 'mangu', 'liquor', 'mecca', 'mayan', 'maid', 'glasses', 'cambodia', 'japan', 'hijab', 'hitam', 'tupai', 'vintage'] },

  { title: '12 / DESIGN STUDIO', cat: ['logo', 'textmaker', 'maker'], cmds: ['hacker', 'neon', 'fire', 'gold', 'logo', 'glitch', 'avenger', 'pubg', 'naruto', 'matrix', 'graffiti', '1000d', '3d', 'rainbow', 'metallic', 'ice', 'snow', 'purple', 'thunder', 'water', 'underwater', '4d', 'luxury', 'silver', 'foggyglass', 'wetglass', 'candy', 'christmas', '3dchristmas', 'sparklechristmas', 'deepsea', 'scifi', 'waterpipe', 'spooky', 'pencil', 'circuit', 'discovery', 'fiction', 'transformer', 'berry', 'magma', '3dstone', 'neonlight', 'harrypotter', 'brokenglass', 'papercut', 'watercolor', 'multicolor', 'neondevil', 'graffitibike', 'cloud', 'honey', 'fruitjuice', 'biscuit', 'wood', 'chocolate', 'strawberry', 'blood', 'dropwater', 'toxic', 'lava', 'rock', 'bloodglass', 'halloween', 'darkgold', 'joker', 'wicker', 'firework', 'skeleton', 'sand', 'glue', '1917', 'leaves'] },

  { title: '13 / AUDIO LAB', cat: ['audio'], cmds: ['deep', 'smooth', 'fat', 'blown', 'radio', 'robot', 'chipmunk', 'nightcore', 'earrape', 'bass', 'reverse', 'slow', 'fast', 'baby', 'demon'] },

  { title: '14 / REACTION ANIMATIONS', cat: ['emoji'], cmds: ['happy', 'heart', 'angry', 'sad', 'shy', 'moon', 'confused', 'hot', 'nikal'] },

  { title: '15 / ARCADE', cat: ['game', 'fun'], cmds: ['tictactoe', 'hangman', 'guess', 'quiz', 'trivia', 'answer', 'truth', 'dare', '8ball', 'compliment', 'insult', 'flirt', 'shayari', 'simp', 'stupid', 'goodnight', 'meme', 'squidgame', 'konami', 'lovetest', 'aura', 'dice', 'roll', 'joke', 'quote', 'fact', 'flip', 'rps', 'ship', 'hug', 'emojimix', 'wcg'] },

  { title: '16 / ANIME UNIVERSE', cat: ['anime', 'reaction'], cmds: ['waifu', 'neko', 'shinobu', 'megumin', 'aizen', 'animequote', 'anime', 'manga', 'topanime', 'topmanga', 'character', 'randomanime', 'seasonal', 'hentai 🔞', 'hentaigif 🔞', 'nom', 'poke', 'cry', 'kiss', 'pat', 'wink', 'facepalm', 'slap', 'bite'] },

  { title: '17 / CINEMA', cat: ['movie', 'series'], cmds: ['selectmovie', 'dlmovie', 'dlseries', 'selectseries', 'seriesinfo'] },

  { title: '18 / SPORTS INTELLIGENCE', cat: ['football', 'soccer', 'sport'], cmds: ['livescore', 'competitions', 'matches', 'standings', 'team', 'head2head', 'matchlist', 'teamperson', 'teammatches', 'areas'] },

  { title: '19 / PUBLIC LOOKUP', cat: ['stalk'], cmds: ['npmstalk', 'wastalk', 'igstalk', 'tiktokstalk', 'twitterstalk', 'ytstalk', 'tgstalk', 'minecraftstalk', 'xboxstalk', 'steamstalk', 'githubstalk'] },

  { title: '20 / DEVELOPER TOOLS', cat: ['github'], cmds: ['ghlogin', 'ghtoken', 'ghcreate', 'ghdelete', 'ghpush', 'ghpushall', 'ghcommit', 'ghfork', 'ghlist', 'ghbranches', 'ghdeletefile', 'ghcreatebranch', 'ghlogout'] },

  { title: '21 / CHANNEL CONTROL', cat: ['channel'], cmds: ['createchannel', 'followchannel', 'unfollowchannel', 'updatechannelname', 'updatechannelpic', 'updatechanneldesc', 'mutechannel', 'unmutechannel', 'deletechannel'] },

  { title: '22 / FINANCE DESK', cat: ['finance', 'money', 'currency', 'crypto'], cmds: ['currencylist', 'rates', 'exchange', 'forex'] },

  { title: '23 / TEMP SERVICES', cat: ['temp', 'mail'], cmds: ['tempmail', 'tempinbox', 'tempnumber', 'checksms', 'listcountries'] },

  { title: '24 / HOSTING PANEL', cat: ['cpanel', 'panel', 'hosting'], cmds: ['addserver', 'delserver', 'listservers', 'sendpanel', '1gb…9gb', 'unli', 'admin', 'addprem', 'delprem', 'premiumlist', 'bothosting'] }
];

// The loaded commands (message.js exports them). Returns null if they are not available.
function getRegistry() {
  try {
    const list = require('../../message').commands;
    if (!Array.isArray(list) || !list.length) return null;

    const names = new Set();
    for (const c of list) {
      names.add(String(c.command).toLowerCase());
      for (const a of c.aliases || []) names.add(String(a).toLowerCase());
    }
    return { list, names };
  } catch {
    return null;
  }
}

// "welcome on/off" -> "welcome", "1gb…9gb" -> "1gb", "hentai 🔞" -> "hentai"
const baseName = entry => entry.split(/[\s…]/)[0].toLowerCase();

// "1gb…9gb" -> ["1gb","2gb",...,"9gb"]  (any other entry -> null)
function expandRange(entry) {
  const r = /^(\d+)([a-z]+)…(\d+)([a-z]+)$/i.exec(entry);
  if (!r || r[2].toLowerCase() !== r[4].toLowerCase()) return null;
  const from = +r[1], to = +r[3];
  if (to < from || to - from > 50) return null;
  return Array.from({ length: to - from + 1 }, (_, i) => `${from + i}${r[2].toLowerCase()}`);
}

const box = (title, items) => {
  const label = String(title).includes('/') ? String(title).split('/').pop().trim() : String(title);
  return [
    `*╭─═━━━ ⚡ ${label} ━━━═─╮*`,
    ...items.map(item => `*│ ✦ .${item}*`),
    `*╰─═━━━━━━━━━━━━━━═─╯*`
  ].join('\n');
};

// pick a section for a command that is not listed above, from the command's own "category"
function sectionByCategory(category) {
  const c = String(category || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!c) return null;
  return SECTIONS.find(sec => (sec.cat || []).some(k => c.startsWith(k))) || null;
}

function buildSections() {
  const reg = getRegistry();
  const shown = new Set();     // names already printed (a command appears only once)
  const listed = new Set();    // every name mentioned in SECTIONS
  const out = [];

  for (const sec of SECTIONS) {
    for (const e of sec.cmds) {
      for (const n of (expandRange(e) || [baseName(e)])) listed.add(n);
    }
  }

  // commands that exist but are not in any list: put them in the section matching their category
  const auto = new Map();      // section title -> [names]
  const extra = [];            // no matching section -> MORE COMMANDS

  if (reg) {
    for (const c of reg.list) {
      if (c.hidden) continue;
      const all = [String(c.command).toLowerCase(), ...(c.aliases || []).map(a => String(a).toLowerCase())];
      if (all.some(n => listed.has(n))) continue;

      const sec = sectionByCategory(c.category);
      if (sec) {
        if (!auto.has(sec.title)) auto.set(sec.title, []);
        auto.get(sec.title).push(c.command);
      } else if (!extra.includes(c.command)) {
        extra.push(c.command);
      }
    }
  }

  for (const sec of SECTIONS) {
    const items = [];

    for (const entry of sec.cmds) {
      const range = expandRange(entry);

      if (range) {
        // show only the numbers that really exist, e.g. "2gb…9gb"
        const have = range.filter(n => !shown.has(n) && (!reg || reg.names.has(n)));
        if (!have.length) continue;
        have.forEach(n => shown.add(n));
        items.push(have.length > 1 ? `${have[0]}…${have[have.length - 1]}` : have[0]);
        continue;
      }

      const base = baseName(entry);
      if (shown.has(base)) continue;
      if (reg && !reg.names.has(base)) continue;   // command is not loaded -> hide it
      shown.add(base);
      items.push(entry);
    }

    for (const name of auto.get(sec.title) || []) {
      if (!shown.has(name.toLowerCase())) { shown.add(name.toLowerCase()); items.push(name); }
    }

    if (items.length) out.push(box(sec.title, items));
  }

  if (extra.length) out.push(box('25 / EXTRA MODULES', extra));

  return out.join('\n\n');
}

module.exports = [
    {
        command: "menu",
        aliases: ["help", "commands"],
        category: "general",
        execute: async (sock, m, { send }) => {
            console.log("[SHADOW MENU] Request received from", m.sender, "in", m.chat);
            const now = new Date();
            const uptime = runtime(process.uptime());
            const registry = getRegistry();
            const commandCount = registry
                ? new Set(registry.list.filter(command => !command.hidden).map(command => String(command.command).toLowerCase())).size
                : 0;
            const sessionSettings = tenant.read(sock, "settings.json", {});
            const prefix = sessionSettings.prefix || ".";
            const mode = sessionSettings.mode || config.mode || "public";
            const owner = "CAHEZTECH";
            const version = packageInfo.version || "1.0.0";

            const menu = `
*╭─═━━━ 🌟 SHADOW X MD 🌟 ━━━═─╮*
│
*│ 👤 ᴏᴡɴᴇʀ: ${owner}*
*│ ⚙️ ᴘʀᴇғɪx: ${prefix}*
*│ ⏱️ ᴜᴘᴛɪᴍᴇ: ${uptime}*
*│ 📊 ᴄᴏᴍᴍᴀɴᴅs: ${commandCount}*
*│ 🛡️ ᴍᴏᴅᴇ: ${mode}*
*│ 🏷️ ᴠᴇʀsɪᴏɴ: ${version}*
│
*╰─═━━━━━━━━━━━━━━═─╯*

${buildSections()}

> > *ᴘᴏᴡᴇʀᴇᴅ ʙʏ ᴄᴀʜᴇᴢᴛᴇᴄʜ ⚡*
*SHADOW X MD • BUILT DIFFERENT*
`;
            try {
                // Send the branded menu image first, then the full vertical command menu.
                // If the image is unavailable, the text menu still goes through.
                try {
                    const image = await getMenuImg();
                    await sock.sendMessage(m.chat, {
                        image,
                        caption: "🌟 *SHADOW X MD*\n*POWERED BY CAHEZTECH ⚡*"
                    }, { quoted: m });
                    console.log("[SHADOW MENU] Image sent successfully to", m.chat);
                } catch (imageError) {
                    console.error("[SHADOW MENU] Image unavailable; sending text menu:", imageError?.stack || imageError);
                }

                await sock.sendMessage(m.chat, { text: menu }, { quoted: m });
                console.log("[SHADOW MENU] Sent successfully to", m.chat);
            } catch (error) {
                console.error("[SHADOW MENU] Send failed:", error?.stack || error);
                try {
                    await sock.sendMessage(m.chat, { text: "SHADOW menu could not be delivered. Please try again." });
                } catch (fallbackError) {
                    console.error("[SHADOW MENU] Fallback send failed:", fallbackError?.message || fallbackError);
                }
            }
        }
    },

    {
        command: "ping",
        aliases: ["p"],
        category: "general",
        execute: async (sock, m, { reply }) => {
            const latency = m.messageTimestamp ? (Date.now() - (m.messageTimestamp * 1000)) : '??';
            const pings = [
                `🏓 Pong! ${latency}ms — faster than your WiFi on a good day.`,
                `⚡ ${latency}ms — I'm basically speed.`,
                `📡 ${latency}ms — the connection is so good I can hear you thinking.`,
                `🛰️ ${latency}ms — signal came from Mars, apparently.`,
                `🤖 ${latency}ms — beep boop, I'm alive!`
            ];
            reply(R(pings));
        }
    },

    {
        command: "alive",
        aliases: ["online", "test"],
        category: "general",
        execute: async (sock, m, { reply }) => {
            const uptime = runtime(process.uptime());
            const memory = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2);
            const ping = m.messageTimestamp ? (Date.now() - (m.messageTimestamp * 1000)) : '??';

            const quotes = [
                `✅ I'm alive and kicking! ⏳ Uptime: ${uptime} | 🧠 RAM: ${memory}MB | 📡 Ping: ${ping}ms`,
                `🟢 Reporting for duty! Uptime: ${uptime} | Ping: ${ping}ms | RAM: ${memory}MB`,
                `💪 Still breathing, human. Uptime: ${uptime} | Ping: ${ping}ms`,
                `🤖 Beep boop… I'm online! Uptime: ${uptime} | Memory: ${memory}MB`,
                `🏃‍♂️ Running like a champ. Uptime: ${uptime} | Ping: ${ping}ms`
            ];

            reply(R(quotes));
        }
    },

    {
        command: "info",
        aliases: ["botinfo", "status"],
        category: "general",
        execute: async (sock, m, { reply }) => {
            const uptime = runtime(process.uptime());
            const memory = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2);
            const platform = os.platform();
            const hostname = os.hostname();
            const nodeVersion = process.version;
            const botName = config.settings?.title || 'SHADOW X MD';
            const owner = config.owner?.[0] || '';
            const ownerJid = owner ? (owner.includes('@') ? owner : owner + '@s.whatsapp.net') : null;

            const infos = [
                `📊 *${botName} Info*\n\n⏳ Uptime: ${uptime}\n🧠 Memory: ${memory} MB\n💻 Platform: ${platform}\n🖥️ Host: ${hostname}\n🔧 Node.js: ${nodeVersion}\n👑 Owner: @${owner}`,
                `🤖 *Bot Status*\n\n🟢 Status: Online\n⏱️ Running: ${uptime}\n📡 Ping: Fast\n🧠 RAM: ${memory}MB\n👤 Owner: @${owner}`,
                `📋 *Technical Info*\n\n⚡ Uptime: ${uptime}\n💾 Memory: ${memory}MB\n🖥️ OS: ${platform}\n🔢 Node: ${nodeVersion}\n👑 @${owner}`
            ];

            reply(R(infos), { mentions: ownerJid ? [ownerJid] : [] });
        }
    },

    {
        command: "owner",
        aliases: ["creator", "dev"],
        category: "general",
        execute: async (sock, m, { reply }) => {
            const ownerNumber = config.owner?.[0] || '';
            if (!ownerNumber) return reply("⚠️ Set OWNER_NUMBER in the hosting environment first.");
            const ownerName = config.settings?.title?.split(' ')[0] || 'SHADOW';
            const ownerJid = ownerNumber.includes('@') ? ownerNumber : ownerNumber + '@s.whatsapp.net';

            const messages = [
                `👑 *Owner:* @${ownerNumber}\n👤 *Name:* ${ownerName}\n\n💬 DM anytime.`,
                `🤴 *The Boss*\n📞 @${ownerNumber}\n👤 ${ownerName}\n\nMessage for business/support.`,
                `🫅 *Contact*\n👤 ${ownerName}\n📱 @${ownerNumber}\n\nDMs open.`,
                `👤 *Bot Creator*\n${ownerName}\n📞 @${ownerNumber}\n\nReach out anytime.`
            ];

            reply(R(messages), { mentions: [ownerJid] });
        }
    },

    {
        command: "repo",
        aliases: ["source", "github", "sc"],
        category: "general",
        execute: async (sock, m, { reply }) => {
            const repoLink = "https://github.com/castro343/shadow-X-MD";
            const ownerName = "SHADOW";
            const ownerContact = "github.com/castro343/shadow-X-MD/issues";
            const botName = config.settings?.title || "SHADOW X MD";

            const texts = [
                `📂 *${botName} – Source Code*\n\n🔗 *Repo:* ${repoLink}\n👤 *Owner:* ${ownerName}\n📞 *Contact:* ${ownerContact}\n\n⭐ Star & fork freely!`,
                `🧬 *Open Source Bot*\n\n💻 *Repo:* ${repoLink}\n👑 *Dev:* ${ownerName}\n📱 *WhatsApp:* ${ownerContact}\n\n🤖 Build your own version.`,
                `⚡ *SHADOW X MD Repository*\n\n🔗 ${repoLink}\n👤 *Maintainer:* ${ownerName}\n📞 ${ownerContact}\n\n📥 Clone, modify, deploy.`
            ];

            reply(texts[Math.floor(Math.random() * texts.length)]);
        }
    },

    {
        command: "pair",
        aliases: ["pairing", "session"],
        category: "general",
        execute: async (sock, m, { args, reply }) => {
            if (!args[0]) return reply("❌ Provide a phone number with country code!\n\n📌 Example: .pair 2547XXXXXXXX");
            const rawNumber = args[0].replace(/[^0-9]/g, "");
            if (!/^\d{10,15}$/.test(rawNumber)) return reply("❌ Invalid phone number. Use 10–15 digits with country code.");
            if (typeof global.pairAccount !== "function") {
                return reply("❌ Pairing service is not ready. Please try again shortly.");
            }

            await reply(`🔐 Requesting a WhatsApp pairing code for +${rawNumber}... Please wait.`);
            try {
                await global.pairAccount(rawNumber, {
                    onCode: async formatted => reply(
                        `✅ *Pairing Code Ready*\n\n📞 *Number:* +${rawNumber}\n🔢 *Code:* *${formatted}*\n\n⏱️ The code expires shortly.\n📱 Open WhatsApp → Linked devices → Link with phone number → Enter this code.`
                    ),
                    onConnected: async () => reply(
                        `🎉 *Successfully connected +${rawNumber}!*\n\nYour SHADOW X MD account is starting now.`
                    ),
                    onError: async err => reply(`❌ Pairing failed: ${err.message || String(err)}`)
                });
            } catch (err) {
                return reply(`❌ ${err.message || String(err)}`);
            }
        }
    }
];