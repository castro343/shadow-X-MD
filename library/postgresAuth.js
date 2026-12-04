const { Pool } = require('pg');
const { initAuthCreds, proto } = require('@whiskeysockets/baileys');

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for PostgreSQL session storage.');

const pendingWrites = new Map();

function enqueueWrite(sessionId, operation) {
  const previous = pendingWrites.get(sessionId) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  pendingWrites.set(sessionId, current);
  current.finally(() => {
    if (pendingWrites.get(sessionId) === current) pendingWrites.delete(sessionId);
  }).catch(() => {});
  return current;
}

async function flushPendingWrites() {
  while (pendingWrites.size) await Promise.allSettled([...pendingWrites.values()]);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 20000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000,
});

pool.on('error', err => {
  console.error('[DATABASE] Idle PostgreSQL client error:', err.message);
});

async function initTables() {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    let client;
    try {
      client = await pool.connect();
      await client.query(`
        CREATE TABLE IF NOT EXISTS whatsapp_sessions (
          session_id VARCHAR(255) NOT NULL,
          key_id VARCHAR(255) NOT NULL,
          key_data TEXT NOT NULL,
          PRIMARY KEY (session_id, key_id)
        );
        CREATE TABLE IF NOT EXISTS whatsapp_settings (
          session_id VARCHAR(255) PRIMARY KEY,
          settings JSONB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS whatsapp_tenant_data (
          session_id VARCHAR(255) NOT NULL,
          data_key VARCHAR(255) NOT NULL,
          data_value JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (session_id, data_key)
        );
        CREATE TABLE IF NOT EXISTS whatsapp_control_tokens (
          session_id VARCHAR(255) PRIMARY KEY,
          token_hash VARCHAR(128) NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS shadow_push_subscriptions (
          id BIGSERIAL PRIMARY KEY,
          session_id VARCHAR(255) NOT NULL,
          endpoint TEXT NOT NULL UNIQUE,
          subscription JSONB NOT NULL,
          preferences JSONB NOT NULL DEFAULT '{"funny":true,"botStatus":true,"updates":true,"security":true}'::jsonb,
          last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          inactivity_stage SMALLINT NOT NULL DEFAULT 0,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS shadow_push_session_idx ON shadow_push_subscriptions(session_id);
        CREATE TABLE IF NOT EXISTS shadow_pulse_accounts (
          session_id VARCHAR(255) PRIMARY KEY,
          welcome_choice VARCHAR(16) NOT NULL CHECK (welcome_choice IN ('later', 'enabled')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS shadow_push_inactivity_idx ON shadow_push_subscriptions(last_seen, inactivity_stage);
      `);
      console.log('[DATABASE] PostgreSQL tables ready.');
      return;
    } catch (err) {
      lastError = err;
      console.error(`[DATABASE] Initialization attempt ${attempt}/4 failed:`, err.message);
      if (attempt < 4) await new Promise(resolve => setTimeout(resolve, attempt * 1500));
    } finally {
      if (client) client.release();
    }
  }
  throw lastError;
}
const initPromise = initTables();
initPromise.catch(err => console.error('Database Init Error after retries:', err.message));

async function usePostgresAuthState(sessionId) {
  const writeData = async (data, id) => enqueueWrite(sessionId, async () => {
    await initPromise;
    await pool.query(
      `INSERT INTO whatsapp_sessions (session_id, key_id, key_data) VALUES ($1, $2, $3)
       ON CONFLICT (session_id, key_id) DO UPDATE SET key_data = EXCLUDED.key_data;`,
      [sessionId, id, JSON.stringify(data, replacer)]
    );
  });

  const readData = async (id) => {
    // A database error must never look like a missing auth key. Returning null
    // here could make Baileys initialize fresh credentials over a saved session.
    await initPromise;
    const res = await pool.query(
      'SELECT key_data FROM whatsapp_sessions WHERE session_id = $1 AND key_id = $2',
      [sessionId, id]
    );
    return res.rows.length ? JSON.parse(res.rows[0].key_data, reviver) : null;
  };

  const creds = (await readData('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          await initPromise;
          if (!ids || ids.length === 0) return {};
          const keyIds = ids.map(id => `${type}-${id}`);
          
          // 🎯 FETCH ALL KEYS IN ONE QUERY
          const res = await pool.query(
            'SELECT key_id, key_data FROM whatsapp_sessions WHERE session_id = $1 AND key_id = ANY($2::varchar[])',
            [sessionId, keyIds]
          );

          const data = {};
          for (const row of res.rows) {
            const originalId = row.key_id.replace(`${type}-`, '');
            let value = JSON.parse(row.key_data, reviver);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[originalId] = value;
          }
          return data;
        },
        set: async (data) => enqueueWrite(sessionId, async () => {
          await initPromise;
          const upserts = [];
          const deletes = [];

          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) {
                upserts.push([sessionId, key, JSON.stringify(value, replacer)]);
              } else {
                deletes.push(key);
              }
            }
          }

          // 🎯 SAVE ALL KEYS AT ONCE USING UNNEST
          if (upserts.length > 0) {
            const query = `
              INSERT INTO whatsapp_sessions (session_id, key_id, key_data)
              SELECT * FROM UNNEST($1::varchar[], $2::varchar[], $3::text[])
              ON CONFLICT (session_id, key_id) DO UPDATE SET key_data = EXCLUDED.key_data;
            `;
            await pool.query(query, [
              upserts.map(u => u[0]),
              upserts.map(u => u[1]),
              upserts.map(u => u[2])
            ]);
          }

          // 🎯 DELETE ALL KEYS AT ONCE
          if (deletes.length > 0) {
            await pool.query('DELETE FROM whatsapp_sessions WHERE session_id = $1 AND key_id = ANY($2::varchar[])', [sessionId, deletes]);
          }
        })
      }
    },
    saveCreds: async () => {
      await writeData(creds, 'creds');
    }
  };
}

async function getAllSavedSessions() {
  await initPromise;
  const res = await pool.query('SELECT DISTINCT session_id FROM whatsapp_sessions');
  return res.rows.map(row => row.session_id);
}

async function promoteAuthState(sourceSessionId, targetSessionId) {
  await initPromise;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const source = await client.query(
      'SELECT key_id, key_data FROM whatsapp_sessions WHERE session_id = $1',
      [sourceSessionId]
    );
    const credsRow = source.rows.find(row => row.key_id === 'creds');
    if (!credsRow) throw new Error('Temporary pairing credentials were not saved.');
    const creds = JSON.parse(credsRow.key_data, reviver);
    if (creds.registered !== true) throw new Error('WhatsApp has not confirmed the linked device.');

    await client.query('DELETE FROM whatsapp_sessions WHERE session_id = $1', [targetSessionId]);
    if (source.rows.length) {
      await client.query(
        `INSERT INTO whatsapp_sessions (session_id, key_id, key_data)
         SELECT $2, key_id, key_data FROM whatsapp_sessions WHERE session_id = $1`,
        [sourceSessionId, targetSessionId]
      );
    }
    await client.query('DELETE FROM whatsapp_sessions WHERE session_id = $1', [sourceSessionId]);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    client.release();
  }
}


async function deleteSession(sessionId) {
  await initPromise;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM whatsapp_sessions WHERE session_id = $1', [sessionId]);
    await client.query('DELETE FROM whatsapp_settings WHERE session_id = $1', [sessionId]);
    await client.query('DELETE FROM whatsapp_control_tokens WHERE session_id = $1', [sessionId]);
    await client.query('DELETE FROM shadow_push_subscriptions WHERE session_id = $1', [sessionId]);
    await client.query('DELETE FROM whatsapp_tenant_data WHERE session_id = $1', [sessionId]);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

async function getTenantData(sessionId) {
  await initPromise;
  const res = await pool.query(
    'SELECT data_key, data_value FROM whatsapp_tenant_data WHERE session_id = $1',
    [sessionId]
  );
  return res.rows;
}

async function saveTenantData(sessionId, key, value) {
  await initPromise;
  await pool.query(
    `INSERT INTO whatsapp_tenant_data (session_id, data_key, data_value)
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (session_id, data_key)
     DO UPDATE SET data_value = EXCLUDED.data_value, updated_at = NOW()`,
    [sessionId, key, JSON.stringify(value)]
  );
}

async function saveControlToken(sessionId, tokenHash) {
  await initPromise;
  await pool.query('INSERT INTO whatsapp_control_tokens (session_id, token_hash) VALUES ($1, $2) ON CONFLICT (session_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, created_at = NOW()', [sessionId, tokenHash]);
}

async function getControlToken(sessionId) {
  await initPromise;
  const res = await pool.query('SELECT token_hash FROM whatsapp_control_tokens WHERE session_id = $1', [sessionId]);
  return res.rows[0]?.token_hash || null;
}

async function getSessionSettings(sessionId) {
  await initPromise;
  const res = await pool.query(
    'SELECT settings FROM whatsapp_settings WHERE session_id = $1',
    [sessionId]
  );
  return res.rows.length > 0 ? res.rows[0].settings : null;
}

async function saveSessionSettings(sessionId, settings) {
  await initPromise;
  await pool.query(
    `INSERT INTO whatsapp_settings (session_id, settings) VALUES ($1, $2)
     ON CONFLICT (session_id) DO UPDATE SET settings = EXCLUDED.settings;`,
    [sessionId, JSON.stringify(settings)]
  );
}

async function getPulseWelcomeChoice(sessionId) {
  await initPromise;
  const res = await pool.query(
    'SELECT welcome_choice FROM shadow_pulse_accounts WHERE session_id = $1',
    [sessionId]
  );
  return res.rows[0]?.welcome_choice || null;
}
async function setPulseWelcomeChoice(sessionId, choice) {
  if (!['later', 'enabled'].includes(choice)) throw new Error('Invalid SHADOW PULSE welcome choice.');
  await initPromise;
  await pool.query(
    'INSERT INTO shadow_pulse_accounts (session_id, welcome_choice) VALUES ($1, $2) ON CONFLICT (session_id) DO UPDATE SET welcome_choice = EXCLUDED.welcome_choice, updated_at = NOW()',
    [sessionId, choice]
  );
}

async function savePushSubscription(sessionId, subscription, preferences) {
  await initPromise;
  await pool.query(
    'INSERT INTO shadow_push_subscriptions (session_id, endpoint, subscription, preferences, last_seen, inactivity_stage) VALUES ($1, $2, $3::jsonb, $4::jsonb, NOW(), 0) ON CONFLICT (endpoint) DO UPDATE SET session_id = EXCLUDED.session_id, subscription = EXCLUDED.subscription, preferences = EXCLUDED.preferences, last_seen = NOW(), inactivity_stage = 0, updated_at = NOW()',
    [sessionId, subscription.endpoint, JSON.stringify(subscription), JSON.stringify(preferences)]
  );
}
async function getPushSubscriptions(sessionId) {
  await initPromise;
  const res = await pool.query('SELECT id, subscription, preferences FROM shadow_push_subscriptions WHERE session_id = $1', [sessionId]);
  return res.rows;
}
async function getPushSubscriptionCount(sessionId) {
  await initPromise;
  const res = await pool.query('SELECT COUNT(*)::int AS count FROM shadow_push_subscriptions WHERE session_id = $1', [sessionId]);
  return res.rows[0]?.count || 0;
}
async function updatePushPreferences(sessionId, preferences) {
  await initPromise;
  await pool.query('UPDATE shadow_push_subscriptions SET preferences = $2::jsonb, updated_at = NOW() WHERE session_id = $1', [sessionId, JSON.stringify(preferences)]);
}
async function updatePushSeen(sessionId) {
  await initPromise;
  await pool.query('UPDATE shadow_push_subscriptions SET last_seen = NOW(), inactivity_stage = 0, updated_at = NOW() WHERE session_id = $1', [sessionId]);
}
async function deletePushSubscription(sessionId, endpoint) {
  await initPromise;
  await pool.query('DELETE FROM shadow_push_subscriptions WHERE session_id = $1 AND endpoint = $2', [sessionId, endpoint]);
}
async function getDueInactivityPushSubscriptions() {
  await initPromise;
  const res = await pool.query("SELECT id, session_id, subscription, inactivity_stage FROM shadow_push_subscriptions WHERE COALESCE((preferences->>'funny')::boolean, true) = true AND ((inactivity_stage = 0 AND last_seen <= NOW() - INTERVAL '3 hours') OR (inactivity_stage = 1 AND last_seen <= NOW() - INTERVAL '12 hours') OR (inactivity_stage = 2 AND last_seen <= NOW() - INTERVAL '24 hours')) ORDER BY last_seen ASC LIMIT 100");
  return res.rows;
}
async function markPushInactivityStage(id, stage) {
  await initPromise;
  await pool.query('UPDATE shadow_push_subscriptions SET inactivity_stage = $2, updated_at = NOW() WHERE id = $1', [id, stage]);
}

function replacer(key, value) {
  if (value && value.type === 'Buffer' && Array.isArray(value.data)) {
    return { type: 'Buffer', data: value.data };
  }
  return value;
}

function reviver(key, value) {
  if (value && value.type === 'Buffer' && Array.isArray(value.data)) {
    return Buffer.from(value.data);
  }
  return value;
}

module.exports = {
  usePostgresAuthState,
  getAllSavedSessions,
  deleteSession,
  promoteAuthState,
  getSessionSettings,
  saveSessionSettings,
  getTenantData,
  saveTenantData,
  saveControlToken,
  getControlToken,
  savePushSubscription,
  getPushSubscriptions,
  getPushSubscriptionCount,
  updatePushPreferences,
  updatePushSeen,
  deletePushSubscription,
  getPulseWelcomeChoice,
  setPulseWelcomeChoice,
  getDueInactivityPushSubscriptions,
  markPushInactivityStage,
  cleanupOldSignalKeys: async () => {},
  flushPendingWrites
};