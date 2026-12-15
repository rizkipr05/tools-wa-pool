import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractPhoneNumber, normalizeJid, parseOptionQty } from './parser.js';

const DEFAULT_SETTINGS = {
  poll_interval_seconds: '15',
  auto_export_enabled: 'true',
  timezone: 'Asia/Jakarta',
  client_label_mode: 'group_and_poll', // 'group_only' | 'poll_only' | 'group_and_poll'
  selected_group_jids: '[]', // JSON array of selected group JIDs; empty = all groups
};

export class AppDatabase {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this._txDepth = 0;
    this.stmts = null;
    this.initSchema();
    this.initStatements();
  }

  initSchema() {
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS chats (
        jid TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        is_group INTEGER NOT NULL DEFAULT 0,
        oldest_msg_id TEXT NOT NULL DEFAULT '',
        oldest_msg_from_me INTEGER NOT NULL DEFAULT 0,
        oldest_msg_ts INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS contacts (
        jid TEXT PRIMARY KEY,
        lid TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '',
        push_name TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_contacts_lid ON contacts(lid);

      CREATE TABLE IF NOT EXISTS polls (
        poll_id TEXT PRIMARY KEY,
        chat_jid TEXT NOT NULL,
        client_name TEXT NOT NULL DEFAULT '',
        poll_name TEXT NOT NULL DEFAULT '',
        creator_jid TEXT NOT NULL DEFAULT '',
        creator_lid TEXT NOT NULL DEFAULT '',
        message_secret_b64 TEXT NOT NULL DEFAULT '',
        options_json TEXT NOT NULL DEFAULT '[]',
        raw_message_json TEXT NOT NULL DEFAULT '',
        selectable_count INTEGER NOT NULL DEFAULT 0,
        is_demo INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_polls_chat ON polls(chat_jid);

      CREATE TABLE IF NOT EXISTS votes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        poll_id TEXT NOT NULL,
        voter_jid TEXT NOT NULL,
        voter_lid TEXT NOT NULL DEFAULT '',
        buyer_name TEXT NOT NULL DEFAULT '',
        buyer_phone TEXT NOT NULL DEFAULT '',
        option_name TEXT NOT NULL,
        clean_option TEXT NOT NULL DEFAULT '',
        option_label TEXT NOT NULL DEFAULT '',
        qty INTEGER NOT NULL DEFAULT 1,
        voted_at INTEGER NOT NULL,
        is_demo INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        UNIQUE(poll_id, voter_jid, option_name),
        FOREIGN KEY (poll_id) REFERENCES polls(poll_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_votes_poll ON votes(poll_id);
      CREATE INDEX IF NOT EXISTS idx_votes_voted_at ON votes(voted_at DESC);

      CREATE TABLE IF NOT EXISTS pending_poll_updates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        poll_id TEXT NOT NULL,
        msg_id TEXT NOT NULL UNIQUE,
        chat_jid TEXT NOT NULL,
        voter_jid TEXT NOT NULL DEFAULT '',
        voter_lid TEXT NOT NULL DEFAULT '',
        voter_push_name TEXT NOT NULL DEFAULT '',
        enc_payload_b64 TEXT NOT NULL,
        enc_iv_b64 TEXT NOT NULL,
        sender_ts_ms INTEGER NOT NULL,
        creation_key_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_poll_id ON pending_poll_updates(poll_id);

      CREATE TABLE IF NOT EXISTS messages_log (
        msg_id TEXT PRIMARY KEY,
        chat_jid TEXT NOT NULL,
        sender_jid TEXT NOT NULL DEFAULT '',
        msg_type TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        timestamp_ms INTEGER NOT NULL,
        processed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_log_ts ON messages_log(timestamp_ms DESC);

      CREATE TABLE IF NOT EXISTS sync_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trigger_type TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        groups_synced INTEGER NOT NULL DEFAULT 0,
        polls_found INTEGER NOT NULL DEFAULT 0,
        votes_processed INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const insertSetting = this.db.prepare(
      'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
    );
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      insertSetting.run(k, v);
    }

    // Safe migration for existing databases created before history anchor columns
    const chatCols = new Set(
      this.db.prepare('PRAGMA table_info(chats)').all().map((c) => c.name)
    );
    if (!chatCols.has('oldest_msg_id')) {
      this.db.exec("ALTER TABLE chats ADD COLUMN oldest_msg_id TEXT NOT NULL DEFAULT ''");
    }
    if (!chatCols.has('oldest_msg_from_me')) {
      this.db.exec('ALTER TABLE chats ADD COLUMN oldest_msg_from_me INTEGER NOT NULL DEFAULT 0');
    }
    if (!chatCols.has('oldest_msg_ts')) {
      this.db.exec('ALTER TABLE chats ADD COLUMN oldest_msg_ts INTEGER NOT NULL DEFAULT 0');
    }
  }

  initStatements() {
    this.stmts = {
      upsertChat: this.db.prepare(`
        INSERT INTO chats (jid, name, is_group, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(jid) DO UPDATE SET
          name = CASE WHEN excluded.name != '' THEN excluded.name ELSE chats.name END,
          is_group = CASE WHEN excluded.is_group = 1 THEN 1 ELSE chats.is_group END,
          updated_at = excluded.updated_at
      `),
      updateUnnamedPollsForChat: this.db.prepare(`
        UPDATE polls
        SET client_name = ?, updated_at = ?
        WHERE chat_jid = ? AND (client_name = '' OR client_name = chat_jid)
      `),
      recordChatOldestMessage: this.db.prepare(`
        INSERT INTO chats (jid, name, is_group, oldest_msg_id, oldest_msg_from_me, oldest_msg_ts, updated_at)
        VALUES (?, '', ?, ?, ?, ?, ?)
        ON CONFLICT(jid) DO UPDATE SET
          oldest_msg_id = CASE
            WHEN chats.oldest_msg_ts = 0 OR excluded.oldest_msg_ts < chats.oldest_msg_ts THEN excluded.oldest_msg_id
            ELSE chats.oldest_msg_id
          END,
          oldest_msg_from_me = CASE
            WHEN chats.oldest_msg_ts = 0 OR excluded.oldest_msg_ts < chats.oldest_msg_ts THEN excluded.oldest_msg_from_me
            ELSE chats.oldest_msg_from_me
          END,
          oldest_msg_ts = CASE
            WHEN chats.oldest_msg_ts = 0 OR excluded.oldest_msg_ts < chats.oldest_msg_ts THEN excluded.oldest_msg_ts
            ELSE chats.oldest_msg_ts
          END
      `),
      hasChatHistoryAnchor: this.db.prepare(`
        SELECT 1 AS ok FROM chats WHERE jid = ? AND oldest_msg_id != '' AND oldest_msg_ts > 0 LIMIT 1
      `),
      upsertContact: this.db.prepare(`
        INSERT INTO contacts (jid, lid, phone, name, push_name, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(jid) DO UPDATE SET
          lid = CASE WHEN excluded.lid != '' THEN excluded.lid ELSE contacts.lid END,
          phone = CASE WHEN excluded.phone != '' THEN excluded.phone ELSE contacts.phone END,
          name = CASE WHEN excluded.name != '' THEN excluded.name ELSE contacts.name END,
          push_name = CASE WHEN excluded.push_name != '' THEN excluded.push_name ELSE contacts.push_name END,
          updated_at = excluded.updated_at
      `),
    };
  }

  runInTransaction(fn) {
    if (this._txDepth > 0) {
      const sp = `sp_${this._txDepth}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      this._txDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // ignore rollback error
        }
        throw err;
      } finally {
        this._txDepth -= 1;
      }
    }

    this._txDepth += 1;
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      this._txDepth -= 1;
    }
  }

  close() {
    this.db.close();
  }

  // --- Settings ---
  getSetting(key, fallback = '') {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }

  getAllSettings() {
    const rows = this.db.prepare('SELECT key, value FROM settings').all();
    const out = { ...DEFAULT_SETTINGS };
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  // --- Chats & Contacts ---
  upsertChat({ jid, name, isGroup }) {
    const norm = normalizeJid(jid);
    if (!norm) return;
    const now = Date.now();
    const cleanName = (name || '').trim();
    this.stmts.upsertChat.run(norm, cleanName, isGroup ? 1 : 0, now);

    // Refresh polls in this chat that don't have a custom client_name yet
    if (cleanName) {
      this.stmts.updateUnnamedPollsForChat.run(cleanName, now, norm);
    }
  }

  hasChatHistoryAnchor(chatJid) {
    const norm = normalizeJid(chatJid);
    if (!norm) return false;
    return Boolean(this.stmts.hasChatHistoryAnchor.get(norm));
  }

  recordChatOldestMessage({ chatJid, msgId, fromMe = false, timestampMs = 0 }) {
    const norm = normalizeJid(chatJid);
    const ts = Number(timestampMs) || 0;
    if (!norm || !msgId || ts <= 0) return;
    const now = Date.now();
    this.stmts.recordChatOldestMessage.run(
      norm,
      norm.endsWith('@g.us') ? 1 : 0,
      String(msgId),
      fromMe ? 1 : 0,
      ts,
      now
    );
  }

  listChatsWithHistoryAnchor({ onlyGroups = true, chatJid = '' } = {}) {
    if (chatJid) {
      const norm = normalizeJid(chatJid);
      return this.db
        .prepare(`
          SELECT jid, name, is_group, oldest_msg_id, oldest_msg_from_me, oldest_msg_ts
          FROM chats
          WHERE jid = ? AND oldest_msg_id != '' AND oldest_msg_ts > 0
        `)
        .all(norm);
    }
    const groupClause = onlyGroups ? 'AND is_group = 1' : '';
    return this.db
      .prepare(`
        SELECT jid, name, is_group, oldest_msg_id, oldest_msg_from_me, oldest_msg_ts
        FROM chats
        WHERE oldest_msg_id != '' AND oldest_msg_ts > 0 ${groupClause}
        ORDER BY updated_at DESC
      `)
      .all();
  }

  listChats() {
    return this.db
      .prepare(`
        SELECT
          c.jid,
          COALESCE(
            NULLIF(c.name, ''),
            NULLIF(ct.name, ''),
            NULLIF(ct.push_name, ''),
            NULLIF(ct.phone, ''),
            c.jid
          ) AS name,
          c.is_group,
          CASE WHEN c.oldest_msg_id != '' AND c.oldest_msg_ts > 0 THEN 1 ELSE 0 END AS has_history_anchor,
          c.updated_at
        FROM chats c
        LEFT JOIN contacts ct
          ON ct.jid = c.jid OR (ct.lid != '' AND ct.lid = c.jid)
        GROUP BY c.jid
        ORDER BY c.is_group DESC, name COLLATE NOCASE ASC
      `)
      .all();
  }

  getChatName(jid) {
    const norm = normalizeJid(jid);
    const row = this.db.prepare('SELECT name FROM chats WHERE jid = ?').get(norm);
    return row?.name || '';
  }

  upsertContact({ jid, lid = '', phone = '', name = '', pushName = '' }) {
    const normJid = normalizeJid(jid);
    const normLid = normalizeJid(lid);
    const keyJid = normJid || normLid;
    if (!keyJid) return;

    const derivedPhone =
      phone || (normJid.endsWith('@s.whatsapp.net') ? extractPhoneNumber(normJid) : '');
    const now = Date.now();

    this.stmts.upsertContact.run(
      keyJid,
      normLid,
      derivedPhone,
      (name || '').trim(),
      (pushName || '').trim(),
      now
    );
  }

  resolveContact(jid, lid = '') {
    const normJid = normalizeJid(jid);
    const normLid = normalizeJid(lid);

    // Prefer rows that have a real phone number and non-masked display name
    const query = `
      SELECT * FROM contacts
      WHERE jid = ? OR lid = ?
      ORDER BY
        CASE WHEN phone != '' THEN 1 ELSE 0 END DESC,
        CASE WHEN name != '' AND name NOT LIKE '%∙%' AND name NOT LIKE '%•%' THEN 1 ELSE 0 END DESC,
        CASE WHEN push_name != '' THEN 1 ELSE 0 END DESC,
        updated_at DESC
      LIMIT 1
    `;

    let row = null;
    if (normJid) {
      row = this.db.prepare(query).get(normJid, normJid);
    }
    if ((!row || !row.phone) && normLid) {
      const lidRow = this.db.prepare(query).get(normLid, normLid);
      if (lidRow && (!row || (lidRow.phone && !row.phone))) {
        row = lidRow;
      }
    }
    return row || null;
  }

  getSelectedGroupJids() {
    try {
      const raw = this.getSetting('selected_group_jids', '[]');
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.map((j) => normalizeJid(j)).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  // --- Polls ---
  upsertPoll({
    pollId,
    chatJid,
    clientName = '',
    pollName = '',
    creatorJid = '',
    creatorLid = '',
    messageSecretB64 = '',
    options = [],
    rawMessageJson = '',
    selectableCount = 0,
    isDemo = false,
    createdAt = Date.now(),
  }) {
    const normChat = normalizeJid(chatJid);
    const resolvedClient = clientName || this.getChatName(normChat) || normChat;
    const now = Date.now();

    this.db
      .prepare(`
        INSERT INTO polls (
          poll_id, chat_jid, client_name, poll_name, creator_jid, creator_lid,
          message_secret_b64, options_json, raw_message_json, selectable_count,
          is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(poll_id) DO UPDATE SET
          client_name = CASE WHEN excluded.client_name != '' AND polls.client_name IN ('', polls.chat_jid) THEN excluded.client_name ELSE polls.client_name END,
          poll_name = CASE WHEN excluded.poll_name != '' THEN excluded.poll_name ELSE polls.poll_name END,
          creator_jid = CASE WHEN excluded.creator_jid != '' THEN excluded.creator_jid ELSE polls.creator_jid END,
          creator_lid = CASE WHEN excluded.creator_lid != '' THEN excluded.creator_lid ELSE polls.creator_lid END,
          message_secret_b64 = CASE WHEN excluded.message_secret_b64 != '' THEN excluded.message_secret_b64 ELSE polls.message_secret_b64 END,
          options_json = CASE WHEN excluded.options_json != '[]' THEN excluded.options_json ELSE polls.options_json END,
          raw_message_json = CASE WHEN excluded.raw_message_json != '' THEN excluded.raw_message_json ELSE polls.raw_message_json END,
          selectable_count = CASE WHEN excluded.selectable_count > 0 THEN excluded.selectable_count ELSE polls.selectable_count END,
          updated_at = excluded.updated_at
      `)
      .run(
        pollId,
        normChat,
        resolvedClient,
        pollName,
        normalizeJid(creatorJid),
        normalizeJid(creatorLid),
        messageSecretB64,
        JSON.stringify(options),
        rawMessageJson,
        Number(selectableCount) || 0,
        isDemo ? 1 : 0,
        Number(createdAt) || now,
        now
      );
  }

  getPollById(pollId) {
    const row = this.db.prepare('SELECT * FROM polls WHERE poll_id = ?').get(pollId);
    if (!row) return null;
    return {
      ...row,
      options: JSON.parse(row.options_json || '[]'),
    };
  }

  updatePollClientName(pollId, clientName) {
    this.db
      .prepare('UPDATE polls SET client_name = ?, updated_at = ? WHERE poll_id = ?')
      .run(String(clientName || '').trim(), Date.now(), pollId);
  }

  listPolls({ includeDemo = true } = {}) {
    const where = includeDemo ? '' : 'WHERE p.is_demo = 0';
    const rows = this.db
      .prepare(`
        SELECT
          p.poll_id,
          p.chat_jid,
          COALESCE(NULLIF(p.client_name, ''), NULLIF(c.name, ''), p.chat_jid) AS client_name,
          p.poll_name,
          p.creator_jid,
          p.creator_lid,
          p.options_json,
          p.selectable_count,
          p.is_demo,
          p.created_at,
          p.updated_at,
          COUNT(DISTINCT v.voter_jid) AS voter_count,
          COUNT(v.id) AS vote_rows,
          COALESCE(SUM(v.qty), 0) AS total_qty
        FROM polls p
        LEFT JOIN chats c ON c.jid = p.chat_jid
        LEFT JOIN votes v ON v.poll_id = p.poll_id
        ${where}
        GROUP BY p.poll_id
        ORDER BY p.updated_at DESC
      `)
      .all();

    return rows.map((r) => ({
      ...r,
      options: JSON.parse(r.options_json || '[]'),
    }));
  }

  // --- Votes ---
  replaceVoterSelection({
    pollId,
    voterJid,
    voterLid = '',
    buyerName = '',
    buyerPhone = '',
    selectedOptionNames = [],
    votedAtMs = Date.now(),
    isDemo = false,
  }) {
    const normVoter = normalizeJid(voterJid) || normalizeJid(voterLid);
    const normLid = normalizeJid(voterLid);
    if (!pollId || !normVoter) return { inserted: 0 };

    const contact = this.resolveContact(normVoter, normLid);
    const resolvedName =
      (buyerName || '').trim() ||
      contact?.name ||
      contact?.push_name ||
      extractPhoneNumber(normVoter, contact?.phone || buyerPhone);
    const resolvedPhone =
      (buyerPhone || '').trim() ||
      contact?.phone ||
      extractPhoneNumber(normVoter);

    const now = Date.now();
    const voteTs = Number(votedAtMs) || now;

    return this.runInTransaction(() => {
      // Remove previous selections by this voter on this poll (supports vote changes / uncheck)
      this.db
        .prepare("DELETE FROM votes WHERE poll_id = ? AND (voter_jid = ? OR (? != '' AND voter_lid = ?))")
        .run(pollId, normVoter, normLid, normLid);

      const insertStmt = this.db.prepare(`
        INSERT INTO votes (
          poll_id, voter_jid, voter_lid, buyer_name, buyer_phone,
          option_name, clean_option, option_label, qty, voted_at, is_demo, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let inserted = 0;
      const seen = new Set();
      for (const optionText of selectedOptionNames) {
        const opt = String(optionText || '').trim();
        if (!opt || seen.has(opt)) continue;
        seen.add(opt);
        const parsed = parseOptionQty(opt);
        insertStmt.run(
          pollId,
          normVoter,
          normLid,
          resolvedName,
          resolvedPhone,
          parsed.rawOption,
          parsed.cleanOption,
          parsed.formatted,
          parsed.qty,
          voteTs,
          isDemo ? 1 : 0,
          now
        );
        inserted += 1;
      }

      this.db.prepare('UPDATE polls SET updated_at = ? WHERE poll_id = ?').run(now, pollId);
      return { inserted };
    });
  }

  /**
   * Backfill missing buyer names/phones on existing votes whenever contact/LID mapping improves.
   */
  enrichVotesFromContacts() {
    const votes = this.db
      .prepare('SELECT id, voter_jid, voter_lid, buyer_name, buyer_phone FROM votes')
      .all();
    if (votes.length === 0) return 0;

    const updateStmt = this.db.prepare(
      'UPDATE votes SET buyer_name = ?, buyer_phone = ?, updated_at = ? WHERE id = ?'
    );
    const now = Date.now();
    let updatedCount = 0;

    this.runInTransaction(() => {
      for (const v of votes) {
        const contact = this.resolveContact(v.voter_jid, v.voter_lid);
        if (!contact) continue;

        const betterPhone =
          contact.phone && (!v.buyer_phone || v.buyer_phone.startsWith('LID:') || v.buyer_phone === '-')
            ? contact.phone
            : v.buyer_phone;
        const candidateName = contact.name || contact.push_name;
        const isGenericName =
          !v.buyer_name ||
          v.buyer_name === v.buyer_phone ||
          v.buyer_name.startsWith('LID:') ||
          v.buyer_name.includes('∙') ||
          v.buyer_name.includes('•') ||
          /^\+?\d{8,}$/.test(v.buyer_name);
        const isCandidateClean =
          candidateName && !candidateName.includes('∙') && !candidateName.includes('•');
        const hasResolvedPhone = betterPhone && !betterPhone.startsWith('LID:') && betterPhone !== '-';
        const betterName =
          isCandidateClean && isGenericName
            ? candidateName
            : v.buyer_name.startsWith('LID:') && hasResolvedPhone
              ? betterPhone
              : v.buyer_name;

        if (betterName !== v.buyer_name || betterPhone !== v.buyer_phone) {
          updateStmt.run(betterName, betterPhone, now, v.id);
          updatedCount += 1;
        }
      }
    });

    return updatedCount;
  }

  listVotes({ pollId = '', chatJid = '', chatJids = [], search = '', includeDemo = true } = {}) {
    const conditions = [];
    const params = [];

    if (pollId) {
      conditions.push('v.poll_id = ?');
      params.push(pollId);
    }
    if (chatJid) {
      conditions.push('p.chat_jid = ?');
      params.push(normalizeJid(chatJid));
    } else if (Array.isArray(chatJids) && chatJids.length > 0) {
      const placeholders = chatJids.map(() => '?').join(', ');
      conditions.push(`(p.chat_jid IN (${placeholders}) OR v.is_demo = 1)`);
      params.push(...chatJids.map((j) => normalizeJid(j)));
    }
    if (!includeDemo) {
      conditions.push('v.is_demo = 0');
    }
    if (search) {
      const like = `%${search.trim()}%`;
      conditions.push(
        '(v.buyer_name LIKE ? OR v.buyer_phone LIKE ? OR v.option_name LIKE ? OR p.client_name LIKE ? OR p.poll_name LIKE ?)'
      );
      params.push(like, like, like, like, like);
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.db
      .prepare(`
        SELECT
          v.id,
          v.poll_id,
          p.chat_jid,
          COALESCE(NULLIF(p.client_name, ''), NULLIF(c.name, ''), p.chat_jid) AS client_name,
          p.poll_name,
          v.voter_jid,
          v.buyer_name,
          v.buyer_phone,
          v.option_name,
          v.clean_option,
          v.option_label,
          v.qty,
          v.voted_at,
          v.is_demo
        FROM votes v
        JOIN polls p ON p.poll_id = v.poll_id
        LEFT JOIN chats c ON c.jid = p.chat_jid
        ${whereClause}
        ORDER BY v.voted_at DESC, v.id DESC
      `)
      .all(...params);
  }

  getVoteSummary({ pollId = '', chatJid = '', chatJids = [], includeDemo = true } = {}) {
    const conditions = [];
    const params = [];

    if (pollId) {
      conditions.push('v.poll_id = ?');
      params.push(pollId);
    }
    if (chatJid) {
      conditions.push('p.chat_jid = ?');
      params.push(normalizeJid(chatJid));
    } else if (Array.isArray(chatJids) && chatJids.length > 0) {
      const placeholders = chatJids.map(() => '?').join(', ');
      conditions.push(`(p.chat_jid IN (${placeholders}) OR v.is_demo = 1)`);
      params.push(...chatJids.map((j) => normalizeJid(j)));
    }
    if (!includeDemo) {
      conditions.push('v.is_demo = 0');
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.db
      .prepare(`
        SELECT
          COALESCE(NULLIF(p.client_name, ''), NULLIF(c.name, ''), p.chat_jid) AS client_name,
          p.poll_name,
          v.option_name,
          v.clean_option,
          COUNT(DISTINCT v.voter_jid) AS total_voters,
          SUM(v.qty) AS total_qty
        FROM votes v
        JOIN polls p ON p.poll_id = v.poll_id
        LEFT JOIN chats c ON c.jid = p.chat_jid
        ${whereClause}
        GROUP BY p.poll_id, v.option_name
        ORDER BY client_name ASC, p.poll_name ASC, total_qty DESC
      `)
      .all(...params);
  }

  deleteVote(voteId) {
    this.db.prepare('DELETE FROM votes WHERE id = ?').run(Number(voteId));
  }

  // --- Pending Poll Updates (retry queue for out-of-order decryption) ---
  enqueuePendingPollUpdate({
    pollId,
    msgId,
    chatJid,
    voterJid,
    voterLid,
    voterPushName,
    encPayloadB64,
    encIvB64,
    senderTsMs,
    creationKey,
  }) {
    this.db
      .prepare(`
        INSERT OR IGNORE INTO pending_poll_updates (
          poll_id, msg_id, chat_jid, voter_jid, voter_lid, voter_push_name,
          enc_payload_b64, enc_iv_b64, sender_ts_ms, creation_key_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        pollId,
        msgId,
        normalizeJid(chatJid),
        normalizeJid(voterJid),
        normalizeJid(voterLid),
        voterPushName || '',
        encPayloadB64,
        encIvB64,
        Number(senderTsMs) || Date.now(),
        JSON.stringify(creationKey || {}),
        Date.now()
      );
  }

  listPendingPollUpdates(maxAttempts = 50, pollId = '') {
    if (pollId) {
      return this.db
        .prepare('SELECT * FROM pending_poll_updates WHERE poll_id = ? AND attempts < ? ORDER BY created_at ASC LIMIT 100')
        .all(pollId, maxAttempts);
    }
    return this.db
      .prepare('SELECT * FROM pending_poll_updates WHERE attempts < ? ORDER BY created_at ASC LIMIT 100')
      .all(maxAttempts);
  }

  deletePendingPollUpdate(id) {
    this.db.prepare('DELETE FROM pending_poll_updates WHERE id = ?').run(id);
  }

  incrementPendingAttempt(id) {
    this.db.prepare('UPDATE pending_poll_updates SET attempts = attempts + 1 WHERE id = ?').run(id);
  }

  // --- Audit & Sync Logs ---
  logMessage({ msgId, chatJid, senderJid = '', msgType, summary = '', timestampMs = Date.now() }) {
    if (!msgId) return;
    this.db
      .prepare(`
        INSERT OR IGNORE INTO messages_log (
          msg_id, chat_jid, sender_jid, msg_type, summary, timestamp_ms, processed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        msgId,
        normalizeJid(chatJid),
        normalizeJid(senderJid),
        msgType,
        summary,
        Number(timestampMs) || Date.now(),
        Date.now()
      );
  }

  listRecentMessages(limit = 30) {
    return this.db
      .prepare('SELECT * FROM messages_log ORDER BY processed_at DESC LIMIT ?')
      .all(limit);
  }

  recordSyncRun({
    triggerType = 'periodic',
    startedAt,
    finishedAt = Date.now(),
    status = 'ok',
    groupsSynced = 0,
    pollsFound = 0,
    votesProcessed = 0,
    notes = '',
  }) {
    this.db
      .prepare(`
        INSERT INTO sync_runs (
          trigger_type, started_at, finished_at, status,
          groups_synced, polls_found, votes_processed, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        triggerType,
        startedAt || finishedAt,
        finishedAt,
        status,
        groupsSynced,
        pollsFound,
        votesProcessed,
        notes
      );
  }

  listSyncRuns(limit = 15) {
    return this.db
      .prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT ?')
      .all(limit);
  }

  getStats() {
    const totals = this.db
      .prepare(`
        SELECT
          (SELECT COUNT(*) FROM polls) AS total_polls,
          (SELECT COUNT(*) FROM votes) AS total_votes,
          (SELECT COUNT(DISTINCT voter_jid) FROM votes) AS total_buyers,
          (SELECT COALESCE(SUM(qty), 0) FROM votes) AS total_qty,
          (SELECT COUNT(*) FROM chats WHERE is_group = 1) AS total_groups,
          (SELECT COUNT(*) FROM chats WHERE is_group = 1 AND oldest_msg_id != '' AND oldest_msg_ts > 0) AS anchored_groups,
          (SELECT COUNT(*) FROM chats) AS total_chats,
          (SELECT COUNT(*) FROM pending_poll_updates) AS pending_updates
      `)
      .get();

    const lastSync = this.db
      .prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1')
      .get();

    return {
      ...totals,
      lastSync: lastSync || null,
    };
  }

  // --- Optional Demo Data for instant preview & Excel testing ---
  seedDemoData() {
    const now = Date.now();
    const hour = 3600 * 1000;

    this.upsertChat({
      jid: '120363000000001@g.us',
      name: 'Client Catering Nusantara',
      isGroup: true,
    });
    this.upsertChat({
      jid: '120363000000002@g.us',
      name: 'Client PO Kue Lebaran',
      isGroup: true,
    });

    this.upsertPoll({
      pollId: 'DEMO_POLL_001',
      chatJid: '120363000000001@g.us',
      clientName: 'Client Catering Nusantara',
      pollName: 'PO Makan Siang Jumat',
      options: [
        { optionName: 'Nasi Ayam Geprek x2' },
        { optionName: 'Nasi Rendang (1 porsi)' },
        { optionName: 'Es Teh Manis x3' },
        { optionName: 'Paket Komplit qty: 2' },
      ],
      selectableCount: 0,
      isDemo: true,
      createdAt: now - 5 * hour,
    });

    this.upsertPoll({
      pollId: 'DEMO_POLL_002',
      chatJid: '120363000000002@g.us',
      clientName: 'Client PO Kue Lebaran',
      pollName: 'Batch 1 Nastar & Kastengel',
      options: [
        { optionName: 'Nastar Premium (2)' },
        { optionName: 'Kastengel Keju x1' },
        { optionName: 'Putri Salju - 3 box' },
      ],
      selectableCount: 0,
      isDemo: true,
      createdAt: now - 3 * hour,
    });

    const demoVotes = [
      {
        pollId: 'DEMO_POLL_001',
        voterJid: '6281234567801@s.whatsapp.net',
        buyerName: 'Budi Santoso',
        buyerPhone: '6281234567801',
        selectedOptionNames: ['Nasi Ayam Geprek x2', 'Es Teh Manis x3'],
        votedAtMs: now - 4 * hour,
      },
      {
        pollId: 'DEMO_POLL_001',
        voterJid: '6285678901202@s.whatsapp.net',
        buyerName: 'Siti Rahmawati',
        buyerPhone: '6285678901202',
        selectedOptionNames: ['Paket Komplit qty: 2'],
        votedAtMs: now - 3.5 * hour,
      },
      {
        pollId: 'DEMO_POLL_001',
        voterJid: '6287712345603@s.whatsapp.net',
        buyerName: 'Andi Wijaya',
        buyerPhone: '6287712345603',
        selectedOptionNames: ['Nasi Rendang (1 porsi)'],
        votedAtMs: now - 2.2 * hour,
      },
      {
        pollId: 'DEMO_POLL_002',
        voterJid: '6281398765404@s.whatsapp.net',
        buyerName: 'Dewi Lestari',
        buyerPhone: '6281398765404',
        selectedOptionNames: ['Nastar Premium (2)', 'Putri Salju - 3 box'],
        votedAtMs: now - 1.5 * hour,
      },
      {
        pollId: 'DEMO_POLL_002',
        voterJid: '6282155566605@s.whatsapp.net',
        buyerName: 'Rendra Pratama',
        buyerPhone: '6282155566605',
        selectedOptionNames: ['Kastengel Keju x1'],
        votedAtMs: now - 0.5 * hour,
      },
    ];

    for (const dv of demoVotes) {
      this.replaceVoterSelection({ ...dv, isDemo: true });
    }
  }

  clearDemoData() {
    this.db.prepare('DELETE FROM votes WHERE is_demo = 1').run();
    this.db.prepare('DELETE FROM polls WHERE is_demo = 1').run();
    this.db.prepare("DELETE FROM chats WHERE jid IN ('120363000000001@g.us', '120363000000002@g.us')").run();
  }

  /**
   * Wipe all account-scoped WhatsApp data (votes, polls, chats, contacts, logs, and group filter)
   * when logging out so switching accounts starts completely clean.
   */
  resetAllData() {
    this.db.exec(`
      BEGIN;
      DELETE FROM votes;
      DELETE FROM pending_poll_updates;
      DELETE FROM polls;
      DELETE FROM chats;
      DELETE FROM contacts;
      DELETE FROM messages_log;
      DELETE FROM sync_runs;
      DELETE FROM sqlite_sequence;
      COMMIT;
    `);
    this.setSetting('selected_group_jids', '[]');
  }
}
