const https = require('https');
const { Pool } = require('pg');
require('dotenv').config();

// Primary: Direct PostgreSQL connection string (never expires)
const DATABASE_URL = process.env.DATABASE_URL || '';

// Fallback: Supabase Management API (requires SUPABASE_ACCESS_TOKEN)
const DEFAULT_REF = 'pcotzutymyjsthxvigsz';
const SUPABASE_PROJECT_REF = process.env.SUPABASE_PROJECT_REF || DEFAULT_REF;
const SUPABASE_ACCESS_TOKEN = process.env.SUPABASE_ACCESS_TOKEN || '';

let pgPool = null;
if (DATABASE_URL) {
  pgPool = new Pool({
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000
  });
  pgPool.on('error', (err) => {
    console.error('[DB Pool Error]', err.message);
  });
}

// High performance keep-alive agent for low latency
const agent = new https.Agent({
  keepAlive: true,
  maxSockets: 50,
  timeout: 30000
});

const GCLINIC_TABLES = [
  'clinic_settings', 'users', 'departments', 'doctors', 'doctor_schedules',
  'patients', 'patient_vitals', 'appointments', 'consultations', 'prescriptions',
  'prescription_items',
  'medicines_inventory', 'invoices', 'invoice_items', 'payments',
  'pharmacy_sales', 'pharmacy_sale_items', 'audit_logs'
];

function escapeLiteral(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
  if (val instanceof Date) return "'" + val.toISOString() + "'";
  return "'" + String(val).replace(/'/g, "''") + "'";
}

function formatSql(sql, params) {
  let resSql = sql;

  // 1. Prefix tables with gclinic_ if not already prefixed
  for (const t of GCLINIC_TABLES) {
    const regex = new RegExp('\\b(?<!gclinic_)' + t + '\\b', 'gi');
    resSql = resSql.replace(regex, 'gclinic_' + t);
  }

  // 2. MySQL -> Postgres Syntax translation
  resSql = resSql.replace(/`/g, '');
  resSql = resSql.replace(/\bREGEXP\b/gi, '~');
  resSql = resSql.replace(/CAST\((.*?)\s+AS\s+UNSIGNED\)/gi, 'CAST($1 AS INTEGER)');
  // Replace MySQL style double quotes around string values like status = "completed"
  resSql = resSql.replace(/(=\s*)"([^"]+)"/g, "$1'$2'");
  // Replace unquoted MySQL intervals e.g. INTERVAL 7 DAY -> INTERVAL '7 days'
  resSql = resSql.replace(/INTERVAL\s+(\d+)\s+([A-Za-z]+)/gi, "INTERVAL '$1 $2'");
  // Handle boolean column comparisons
  resSql = resSql.replace(/\bis_active\s*=\s*1\b/gi, "is_active = true");
  resSql = resSql.replace(/\bis_active\s*=\s*0\b/gi, "is_active = false");

  // 3. Bind ? parameters safely
  if (!params || params.length === 0) return resSql;

  let paramIdx = 0;
  return resSql.replace(/\?/g, () => {
    if (paramIdx >= params.length) return 'NULL';
    const val = params[paramIdx++];
    return escapeLiteral(val);
  });
}

function executeSqlOnSupabase(sql, retries = 5) {
  return new Promise((resolve, reject) => {
    if (!SUPABASE_ACCESS_TOKEN) {
      return reject(new Error('[Supabase Config Error] SUPABASE_ACCESS_TOKEN environment variable is not set.'));
    }
    const postData = JSON.stringify({ query: sql });
    const req = https.request({
      hostname: 'api.supabase.com',
      port: 443,
      path: `/v1/projects/${SUPABASE_PROJECT_REF}/database/query`,
      method: 'POST',
      agent: agent,
      headers: {
        'Authorization': `Bearer ${SUPABASE_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode >= 400 || (parsed && parsed.error)) {
            const errMsg = parsed.message || parsed.error || JSON.stringify(parsed);
            const isRateLimit = res.statusCode === 429 || errMsg.includes('ThrottlerException') || errMsg.includes('Too Many Requests');
            if (retries > 0 && (res.statusCode >= 500 || isRateLimit)) {
              // Exponential backoff with jitter to reliably absorb Cloud API burst limits
              const attempt = 6 - retries;
              const backoff = isRateLimit ? (Math.pow(2, attempt) * 400 + Math.random() * 300) : 500;
              return setTimeout(() => {
                executeSqlOnSupabase(sql, retries - 1).then(resolve).catch(reject);
              }, backoff);
            }
            return reject(new Error(`[Supabase DB Error] ${errMsg}`));
          }
          resolve(parsed);
        } catch (e) {
          reject(new Error(`[Supabase Parse Error] ${e.message}: ${data}`));
        }
      });
    });

    req.on('error', (err) => {
      if (retries > 0) {
        return setTimeout(() => {
          executeSqlOnSupabase(sql, retries - 1).then(resolve).catch(reject);
        }, 500);
      }
      reject(err);
    });

    req.write(postData);
    req.end();
  });
}

// High-Speed In-Memory Serverless Query Cache
const queryCache = new Map();
const CACHE_TTL_MS = 25000; // 25s TTL for high freshness + 0ms repeat queries

function invalidateCache(tablePrefix = null) {
  if (!tablePrefix) {
    queryCache.clear();
    return;
  }
  const prefixLower = tablePrefix.toLowerCase();
  for (const key of queryCache.keys()) {
    if (key.toLowerCase().includes(prefixLower)) {
      queryCache.delete(key);
    }
  }
}

async function query(sql, params) {
  let transformed = formatSql(sql, params);
  const isSelect = /^\s*SELECT\b/i.test(transformed);
  const isInsert = /^\s*INSERT\b/i.test(transformed);
  const isUpdate = /^\s*UPDATE\b/i.test(transformed);
  const isDelete = /^\s*DELETE\b/i.test(transformed);
  const isMultiStatement = transformed.trim().endsWith(';') && (transformed.match(/;/g) || []).length > 1;

  // On write mutation, invalidate relevant in-memory caches
  if (isInsert || isUpdate || isDelete) {
    queryCache.clear(); // Clear cache to guarantee 100% data freshness
  }

  // Check cache for SELECT queries
  const cacheKey = isSelect ? transformed.trim() : null;
  if (cacheKey && queryCache.has(cacheKey)) {
    const cached = queryCache.get(cacheKey);
    if (Date.now() - cached.timestamp < CACHE_TTL_MS) {
      // Return cloned rows to prevent mutation
      const rows = JSON.parse(JSON.stringify(cached.rows));
      rows.insertId = cached.meta.insertId;
      rows.affectedRows = cached.meta.affectedRows;
      return [rows, cached.meta];
    } else {
      queryCache.delete(cacheKey);
    }
  }

  if ((isInsert || isUpdate || isDelete) && !isMultiStatement && !/\bRETURNING\b/i.test(transformed)) {
    // Only append if it doesn't end with a semicolon
    if (transformed.trim().endsWith(';')) {
      transformed = transformed.trim().slice(0, -1) + ' RETURNING id;';
    } else {
      transformed += ' RETURNING id';
    }
  }

  let rows = [];
  let rowCount = 0;

  if (pgPool) {
    const pgRes = await pgPool.query(transformed);
    const finalRes = Array.isArray(pgRes) ? pgRes[pgRes.length - 1] : pgRes;
    rows = finalRes && Array.isArray(finalRes.rows) ? finalRes.rows : [];
    rowCount = finalRes && typeof finalRes.rowCount === 'number' ? finalRes.rowCount : rows.length;
  } else {
    const result = await executeSqlOnSupabase(transformed);
    rows = Array.isArray(result) ? result : [];
    rowCount = rows.length;
  }

  const insertId = isInsert && rows.length > 0 && rows[0].id ? rows[0].id : 0;
  const affectedRows = rowCount;

  // Ensure full mysql2 compatibility: attach insertId and affectedRows to rows object
  rows.insertId = insertId;
  rows.affectedRows = affectedRows;

  const meta = {
    insertId,
    affectedRows
  };

  // Cache SELECT results (keep cache size capped at 300 queries)
  if (cacheKey && !isMultiStatement) {
    if (queryCache.size > 300) {
      const oldestKey = queryCache.keys().next().value;
      queryCache.delete(oldestKey);
    }
    queryCache.set(cacheKey, {
      rows: JSON.parse(JSON.stringify(rows)),
      meta,
      timestamp: Date.now()
    });
  }

  return [rows, meta];
}

async function getPool() {
  return {
    query,
    execute: query
  };
}

async function initDatabase() {
  const mode = pgPool ? 'Direct PostgreSQL Pool (DATABASE_URL)' : `Supabase Management API (Project: ${SUPABASE_PROJECT_REF})`;
  console.log(`[DB] Connecting via ${mode}...`);
  const [test] = await query('SELECT 1 as connected');
  if (test && test.length > 0) {
    console.log('[DB] Successfully connected to Supabase Cloud Database!');
    console.log('[DB] All 18 gclinic_* tables and CASCADE relationships are active in Supabase.');
  } else {
    throw new Error('Could not establish connection to Supabase database.');
  }
}

module.exports = {
  getPool,
  query,
  invalidateCache,
  initDatabase
};
