// SHADOW X MD - GETLINKS
// Owner-controlled link collection from groups where this bot account is present.
// Link collection runs silently in groups; links are forwarded only to the owner's DM.

const tenant = require('../library/tenant');

const FILE = 'getlinks.json';
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"']+|(?:chat\.whatsapp\.com|wa\.me)\/[^\s<>"']+/gi;
const DEDUPE_TTL = 10 * 60 * 1000;
const recentLinks = new Map();
const handledMessages = new Set();

const load = sock => {
  try {
    const value = tenant.read(sock, FILE, {});
    return {
      enabled: value.enabled === true,
    };
  } catch {
    return { enabled: false };
  }
};

const save = (sock, value) => {
  try {
    tenant.write(sock, FILE, value);
    return true;
  } catch (error) {
    console.error('[GETLINKS] Save failed:', error.message);
    return false;
  }
};

const ownerJid = sock => {
  const raw = String(sock.user?.id || sock.user?.jid || '');
  const number = raw.split('@')[0].split(':')[0].replace(/\D/g, '');
  return /^\d{7,15}$/.test(number) ? number + '@s.whatsapp.net' : raw;
};

const extractLinks = text => {
  const matches = String(text || '').match(URL_RE) || [];
  return [...new Set(matches.map(link => link.replace(/[),.!?;:]+$/g, '')).filter(Boolean))].slice(0, 10);
};

const remember = (set, value, max = 500) => {
  set.add(value);
  if (set.size > max) set.delete(set.values().next().value);
};

const panel = cfg => `🔗 *SHADOW GETLINKS*

• Status: ${cfg.enabled ? 'ON ✅' : 'OFF ❌'}
• Group chats notified: ${cfg.notifiedGroups.length}

*Commands*
.getlinks on
.getlinks off
.getlinks status

When ON, links shared in groups where this bot is present are silently sent to this account owner's private DM. No messages are posted in groups.`;

// Runs on group messages before command parsing.
async function onMessage(sock, m) {
  if (!m.isGroup || m.fromMe || !m.text || !m.id) return;

  const cfg = load(sock);
  if (!cfg.enabled) return;

  const links = extractLinks(m.text);
  if (!links.length) return;

  const messageKey = String(sock.user?.id || '') + ':' + m.chat + ':' + m.id;
  if (handledMessages.has(messageKey)) return;
  remember(handledMessages, messageKey);

  const recipient = ownerJid(sock);
  if (!recipient || !recipient.includes('@')) return;

  const now = Date.now();
  const freshLinks = links.filter(link => {
    const key = String(sock.user?.id || '') + ':' + link.toLowerCase();
    const previous = recentLinks.get(key) || 0;
    if (now - previous < DEDUPE_TTL) return false;
    recentLinks.set(key, now);
    return true;
  });
  if (!freshLinks.length) return;

  // Bound the in-memory dedupe cache so it cannot grow without limit.
  if (recentLinks.size > 2000) {
    for (const [key, time] of recentLinks) {
      if (now - time >= DEDUPE_TTL || recentLinks.size > 1500) recentLinks.delete(key);
      if (recentLinks.size <= 1500) break;
    }
  }

  let groupName = m.chat;
  try {
    const metadata = await sock.groupMetadata(m.chat);
    groupName = metadata?.subject || groupName;
  } catch {}

  const sender = String(m.sender || '').split('@')[0].split(':')[0];
  const body = [
    '🔗 *NEW GROUP LINKS*',
    `📍 Group: ${groupName}`,
    `👤 Shared by: ${sender ? '@' + sender : 'Unknown'}`,
    '',
    ...freshLinks.map((link, index) => `${index + 1}. ${link}`),
    '',
    '_Sent by SHADOW GETLINKS_'
  ].join('\n');

  try {
    await sock.sendMessage(recipient, { text: body });
  } catch (error) {
    console.log('[GETLINKS] DM delivery failed:', error.message);
  }
}

module.exports = {
  command: 'getlinks',
  category: 'owner',
  owner: true,
  group: false,
  onMessage,

  execute: async (sock, m, { args, reply }) => {
    const action = String(args[0] || 'status').toLowerCase();
    const cfg = load(sock);

    if (action === 'on') {
      cfg.enabled = true;
      if (!save(sock, cfg)) return reply('❌ Could not save GETLINKS settings.');
      return reply('✅ *GETLINKS is ON.*\nI will silently watch group messages for links and send new links to your private DM. No notices will be posted in groups.');
    }

    if (action === 'off') {
      cfg.enabled = false;
      if (!save(sock, cfg)) return reply('❌ Could not save GETLINKS settings.');
      return reply('🛑 *GETLINKS is OFF.* No more group links will be forwarded.');
    }

    if (action === 'status') return reply(panel(cfg));

    return reply('Usage:\n.getlinks on\n.getlinks off\n.getlinks status');
  }
};
