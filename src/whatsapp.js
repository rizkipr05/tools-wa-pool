import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  decryptPollVote,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  isJidGroup,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { extractPhoneNumber, normalizeJid } from './parser.js';

function toBuffer(val) {
  if (!val) return null;
  if (Buffer.isBuffer(val)) return val;
  if (val instanceof Uint8Array) return Buffer.from(val);
  if (Array.isArray(val)) return Buffer.from(val);
  if (typeof val === 'string') return Buffer.from(val, 'base64');
  if (typeof val === 'object') {
    if (val.type === 'Buffer' && Array.isArray(val.data)) {
      return Buffer.from(val.data);
    }
    const keys = Object.keys(val);
    if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
      const arr = keys
        .map((k) => Number(k))
        .sort((a, b) => a - b)
        .map((k) => val[k]);
      return Buffer.from(arr);
    }
  }
  return null;
}

function toTimestampMs(val, fallbackMs = Date.now()) {
  if (val == null) return fallbackMs;
  if (typeof val === 'object' && typeof val.toNumber === 'function') {
    const n = val.toNumber();
    return n > 1e12 ? n : n * 1000;
  }
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallbackMs;
  return n > 1e12 ? n : n * 1000;
}

const WRAPPER_FIELDS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'editedMessage',
  'documentWithCaptionMessage',
  'deviceSentMessage',
  'associatedChildMessage',
  'groupMentionedMessage',
  'botInvokeMessage',
  'botForwardedMessage',
  'groupStatusMessage',
  'groupStatusMessageV2',
  'pollCreationOptionImageMessage',
  'pollCreationMessageV4',
];

function unwrapMessageWithSecrets(rawMsg) {
  let content = rawMsg;
  const secrets = [];

  for (let depth = 0; depth < 10 && content; depth++) {
    if (content.messageContextInfo?.messageSecret) {
      secrets.push(content.messageContextInfo.messageSecret);
    }
    let next = null;
    for (const field of WRAPPER_FIELDS) {
      if (content[field]?.message) {
        next = content[field].message;
        break;
      }
    }
    if (!next) break;
    content = next;
  }

  if (content?.messageContextInfo?.messageSecret) {
    secrets.push(content.messageContextInfo.messageSecret);
  }

  return { content: content || null, secrets };
}

function unwrapMessageContent(rawMsg) {
  return unwrapMessageWithSecrets(rawMsg).content;
}

function extractPollCreation(rawMsg) {
  const { content: unwrapped, secrets } = unwrapMessageWithSecrets(rawMsg);
  if (!unwrapped) return null;

  const v4Direct =
    unwrapped.pollCreationMessageV4 &&
    !unwrapped.pollCreationMessageV4.message &&
    (unwrapped.pollCreationMessageV4.options || unwrapped.pollCreationMessageV4.name)
      ? unwrapped.pollCreationMessageV4
      : null;

  const poll =
    unwrapped.pollCreationMessage ||
    unwrapped.pollCreationMessageV2 ||
    unwrapped.pollCreationMessageV3 ||
    unwrapped.pollCreationMessageV5 ||
    v4Direct ||
    null;

  if (!poll) return null;

  const secretCandidates = [
    ...secrets,
    poll?.contextInfo?.messageSecret,
    poll?.encKey,
  ];
  let secretBuf = null;
  for (const cand of secretCandidates) {
    const buf = toBuffer(cand);
    if (buf && buf.length > 0) {
      secretBuf = buf;
      break;
    }
  }

  const options = (poll.options || []).map((opt) => {
    const optionName = opt?.optionName || '';
    const hashHex = crypto.createHash('sha256').update(Buffer.from(optionName)).digest('hex');
    return { optionName, hashHex };
  });

  return {
    pollName: poll.name || 'Polling Tanpa Judul',
    selectableCount: Number(poll.selectableOptionsCount) || 0,
    options,
    messageSecretB64: secretBuf ? secretBuf.toString('base64') : '',
  };
}

function extractPollUpdate(rawMsg) {
  const unwrapped = unwrapMessageContent(rawMsg);
  return unwrapped?.pollUpdateMessage || null;
}

export class WhatsAppService extends EventEmitter {
  constructor({ db, authDir, onDataChanged = () => {} }) {
    super();
    this.db = db;
    this.authDir = authDir;
    this.onDataChanged = onDataChanged;

    this.sock = null;
    this.status = 'disconnected'; // disconnected | connecting | qr | connected
    this.qrDataUrl = null;
    this.qrUpdatedAt = null;
    this.pairingCode = null;
    this.waVersion = null;
    this.me = null;
    this.lastError = null;

    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.pollTimer = null;
    this.initialSyncTimer = null;
    this.autoHistoryScanTimer = null;
    this.isSyncing = false;
    this.isScanningHistory = false;
    this.autoScannedChatJids = new Set();
    this.pendingHistoryRecoveryByChat = new Map();
    this.lastGroupFetchAt = 0;
    this.suppressGroupUpdateEvent = false;
    this._activeSyncPromise = null;
    this.isStarting = false;
    this.manualLogout = false;
    this.sessionGeneration = 0;

    this.logger = pino({ level: process.env.WA_LOG_LEVEL || 'silent' });
  }

  getStatus() {
    const intervalSec = Math.max(5, Number(this.db.getSetting('poll_interval_seconds', '15')) || 15);
    return {
      status: this.status,
      qrDataUrl: this.qrDataUrl,
      qrUpdatedAt: this.qrUpdatedAt,
      pairingCode: this.pairingCode,
      waVersion: this.waVersion,
      me: this.me,
      lastError: this.lastError,
      isSyncing: this.isSyncing,
      isScanningHistory: this.isScanningHistory,
      pollIntervalSeconds: intervalSec,
    };
  }

  emitStatus() {
    this.emit('status', this.getStatus());
  }

  async start() {
    if (this.isStarting) return;
    if (this.sock && (this.status === 'connected' || this.status === 'connecting' || this.status === 'qr')) {
      return;
    }

    this.isStarting = true;
    this.manualLogout = false;
    this.lastError = null;
    this.status = 'connecting';
    this.emitStatus();

    try {
      fs.mkdirSync(this.authDir, { recursive: true });
      const { state, saveCreds } = await useMultiFileAuthState(this.authDir);

      let version;
      try {
        const res = await fetchLatestWaWebVersion({
          signal: AbortSignal.timeout(5000),
        });
        version = res.version;
      } catch {
        try {
          const fallback = await fetchLatestBaileysVersion();
          version = fallback.version;
        } catch {
          version = undefined;
        }
      }
      this.waVersion = version || null;
      if (version) {
        console.log(`[WA] Menggunakan versi WA Web: ${version.join('.')}`);
      }

      const sock = makeWASocket({
        version,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, this.logger),
        },
        logger: this.logger,
        browser: Browsers.macOS('Chrome'),
        syncFullHistory: true,
        shouldSyncHistoryMessage: () => true,
        enableAutoSessionRecreation: true,
        markOnlineOnConnect: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        getMessage: async (key) => {
          if (!key?.id) return undefined;
          const poll = this.db.getPollById(key.id);
          if (poll?.raw_message_json) {
            try {
              return JSON.parse(poll.raw_message_json);
            } catch {
              return undefined;
            }
          }
          return undefined;
        },
      });

      this.sock = sock;
      sock.ev.on('creds.update', async () => {
        if (this.sock !== sock || this.manualLogout) return;
        this.syncMeFromSocket(sock);
        await saveCreds();
      });

      sock.ev.on('connection.update', async (update) => {
        if (this.sock !== sock) return;
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, {
              width: 360,
              margin: 4,
              errorCorrectionLevel: 'M',
              color: { dark: '#000000', light: '#ffffff' },
            });
            this.qrUpdatedAt = Date.now();
            this.status = 'qr';
            this.lastError = null;
            console.log('[WA] QR Code siap di-scan.');
            this.emitStatus();
          } catch (err) {
            this.lastError = `Gagal membuat QR Code: ${err.message}`;
            this.emitStatus();
          }
        }

        if (connection === 'open') {
          this.handleConnectionOpen(sock);
        }

        if (connection === 'close') {
          this.stopPollingLoop();
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const errMessage = lastDisconnect?.error?.message || '';
          const loggedOut =
            statusCode === DisconnectReason.loggedOut ||
            statusCode === DisconnectReason.forbidden ||
            statusCode === DisconnectReason.badSession ||
            statusCode === DisconnectReason.multideviceMismatch;
          const restartRequired = statusCode === DisconnectReason.restartRequired;
          const qrExpired =
            statusCode === DisconnectReason.timedOut ||
            /qr refs/i.test(errMessage);

          console.log(`[WA] Koneksi ditutup (code=${statusCode ?? 'unknown'}): ${errMessage || '-'}`);

          this.sock = null;
          this.me = null;
          this.qrDataUrl = null;

          if (loggedOut || this.manualLogout) {
            this.sessionGeneration += 1;
            this.status = 'disconnected';
            this.pairingCode = null;
            this.lastError = loggedOut ? 'Sesi WhatsApp logout/keluar. Semua data telah direset, silakan scan QR baru.' : null;
            this.clearAuthFiles();
            this.db.resetAllData();
            this.emitStatus();
            this.notifyChange('logout-reset');
            // Automatically spin up a fresh QR session so user can scan again
            if (!this.manualLogout) {
              this.scheduleReconnect(1500);
            }
          } else if (restartRequired || qrExpired) {
            // Normal handshake step right after scanning QR (515) or QR cycle expiry (408)
            this.status = 'connecting';
            this.lastError = null;
            this.reconnectAttempts = 0;
            this.emitStatus();
            this.scheduleReconnect(qrExpired ? 1000 : 500);
          } else {
            this.status = 'disconnected';
            this.lastError = errMessage
              ? `Koneksi terputus (kode ${statusCode || '-'} - ${errMessage}), menyambung ulang...`
              : 'Koneksi terputus, menyambung ulang...';
            this.emitStatus();
            const delay = Math.min(30000, 2000 * Math.pow(1.5, this.reconnectAttempts));
            this.reconnectAttempts += 1;
            this.scheduleReconnect(delay);
          }
        }
      });

      // Historical sync (chats, contacts, old poll messages & pollUpdates)
      sock.ev.on('messaging-history.set', ({ chats = [], contacts = [], messages = [], syncType, progress }) => {
        if (this.sock !== sock || this.manualLogout) return;
        const startedAt = Date.now();
        const statsBefore = this.db.getStats();
        let groupsInBatch = 0;

        // Collect any embedded latest messages on chat objects if missing from top-level messages
        const seenMsgIds = new Set();
        for (const m of messages) {
          if (m?.key?.id) seenMsgIds.add(m.key.id);
        }
        const allMessages = [...messages];
        for (const c of chats) {
          for (const cm of c?.messages || []) {
            const innerMsg = cm?.message || cm;
            if (innerMsg?.key && (!innerMsg.key.id || !seenMsgIds.has(innerMsg.key.id))) {
              if (innerMsg.key.id) seenMsgIds.add(innerMsg.key.id);
              allMessages.push(innerMsg);
            }
          }
        }

        let changed = false;
        this.db.runInTransaction(() => {
          for (const c of chats) {
            if (c?.id) {
              const isGrp = isJidGroup(c.id);
              if (isGrp) groupsInBatch += 1;
              this.db.upsertChat({
                jid: c.id,
                name: c.name || c.subject || '',
                isGroup: isGrp,
              });
            }
          }
          this.ingestContacts(contacts);

          // First pass: poll creation messages so secrets exist before poll update messages
          for (const msg of allMessages) {
            if (this.ingestMessage(msg, { onlyPollCreations: true })) changed = true;
          }
          // Second pass: poll update messages
          for (const msg of allMessages) {
            if (this.ingestMessage(msg, { onlyPollUpdates: true })) changed = true;
          }

          if (changed) {
            this.db.enrichVotesFromContacts();
          }
        });

        const statsAfter = this.db.getStats();
        const newPolls = Math.max(0, statsAfter.total_polls - statsBefore.total_polls);
        const newVotes = Math.max(0, statsAfter.total_votes - statsBefore.total_votes);
        const syncLabel = syncType != null ? `type=${syncType}` : 'history';
        const progressLabel = progress != null ? ` (${progress}%)` : '';
        console.log(
          `[WA] History sync ${syncLabel}${progressLabel}: ${chats.length} chat (${groupsInBatch} grup), ${allMessages.length} pesan, +${newPolls} polling, +${newVotes} vote`
        );

        if (chats.length > 0 || allMessages.length > 0 || contacts.length > 0 || changed) {
          this.db.recordSyncRun({
            triggerType: 'history-sync',
            startedAt,
            finishedAt: Date.now(),
            status: 'ok',
            groupsSynced: groupsInBatch,
            pollsFound: statsAfter.total_polls,
            votesProcessed: newVotes,
            notes: `History sync${progressLabel}: ${chats.length} chat, ${allMessages.length} pesan, +${newPolls} polling`,
          });
          this.notifyChange('history-sync');

          // Debounced auto-scan for anchored groups not yet scanned in this session if no polls found yet
          if (statsAfter.total_polls === 0) {
            this.scheduleAutoHistoryScan();
          }
        }
      });

      sock.ev.on('chats.upsert', (chats) => {
        if (this.sock !== sock || this.manualLogout) return;
        let added = 0;
        let changed = false;
        this.db.runInTransaction(() => {
          for (const c of chats || []) {
            if (c?.id) {
              added += 1;
              this.db.upsertChat({
                jid: c.id,
                name: c.name || c.subject || '',
                isGroup: isJidGroup(c.id),
              });
              for (const cm of c.messages || []) {
                const innerMsg = cm?.message || cm;
                if (innerMsg?.key && this.ingestMessage(innerMsg)) {
                  changed = true;
                }
              }
            }
          }
        });
        if (changed) {
          this.notifyChange('chats-upsert');
        } else if (added > 0) {
          this.emit('sync', { triggerType: 'chats-upsert', groupsSynced: added, votesProcessed: 0, finishedAt: Date.now() });
        }
      });

      sock.ev.on('chats.update', (updates) => {
        if (this.sock !== sock || this.manualLogout) return;
        this.db.runInTransaction(() => {
          for (const c of updates || []) {
            if (c?.id && (c.name || c.subject)) {
              this.db.upsertChat({
                jid: c.id,
                name: c.name || c.subject || '',
                isGroup: isJidGroup(c.id),
              });
            }
          }
        });
      });

      sock.ev.on('contacts.upsert', (contacts) => {
        if (this.sock !== sock || this.manualLogout) return;
        this.ingestContacts(contacts);
      });

      sock.ev.on('contacts.update', (contacts) => {
        if (this.sock !== sock || this.manualLogout) return;
        this.ingestContacts(contacts);
      });

      sock.ev.on('groups.upsert', (groups) => {
        if (this.sock !== sock || this.manualLogout) return;
        this.ingestGroups(groups);
        if (groups?.length) {
          this.emit('sync', { triggerType: 'groups-upsert', groupsSynced: groups.length, votesProcessed: 0, finishedAt: Date.now() });
        }
      });

      sock.ev.on('groups.update', (groups) => {
        if (this.sock !== sock || this.manualLogout || this.suppressGroupUpdateEvent) return;
        this.ingestGroups(groups);
        if (groups?.length) {
          this.emit('sync', { triggerType: 'groups-update', groupsSynced: groups.length, votesProcessed: 0, finishedAt: Date.now() });
        }
      });

      // Real-time incoming messages (poll creations & poll updates)
      sock.ev.on('messages.upsert', ({ messages = [] }) => {
        if (this.sock !== sock || this.manualLogout) return;
        let changed = false;
        this.db.runInTransaction(() => {
          if (messages.length > 1) {
            for (const msg of messages) {
              if (this.ingestMessage(msg, { onlyPollCreations: true, allowHistoryRecovery: true })) changed = true;
            }
            for (const msg of messages) {
              if (this.ingestMessage(msg, { onlyPollUpdates: true, allowHistoryRecovery: true })) changed = true;
            }
          } else {
            for (const msg of messages) {
              if (this.ingestMessage(msg, { allowHistoryRecovery: true })) changed = true;
            }
          }
        });
        if (changed) {
          this.notifyChange('realtime-message');
        }
      });

      // Aggregated poll updates (when emitted directly)
      sock.ev.on('messages.update', (updates) => {
        if (this.sock !== sock || this.manualLogout) return;
        let changed = false;
        for (const item of updates || []) {
          const pollId = item?.key?.id;
          const pollUpdates = item?.update?.pollUpdates;
          if (pollId && Array.isArray(pollUpdates) && pollUpdates.length > 0) {
            for (const pu of pollUpdates) {
              if (this.ingestPreDecryptedPollUpdate(pollId, item.key, pu)) {
                changed = true;
              }
            }
          }
          if (item?.update?.message && item?.key) {
            if (
              this.ingestMessage({
                key: item.key,
                message: item.update.message,
                messageTimestamp: item.update.messageTimestamp,
              })
            ) {
              changed = true;
            }
          }
        }
        if (changed) {
          this.notifyChange('messages-update');
        }
      });
    } catch (err) {
      this.status = 'disconnected';
      this.lastError = err.message;
      this.emitStatus();
    } finally {
      this.isStarting = false;
    }
  }

  scheduleReconnect(delayMs) {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.start().catch(() => {});
    }, delayMs);
  }

  clearAuthFiles() {
    try {
      if (fs.existsSync(this.authDir)) {
        fs.rmSync(this.authDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup error
    }
  }

  async refreshQr() {
    if (this.status === 'connected') return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const oldSock = this.sock;
    this.sock = null;
    if (oldSock) {
      try {
        oldSock.end(new Error('Refresh QR'));
      } catch {
        // ignore
      }
    }

    this.clearAuthFiles();
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.lastError = null;
    this.reconnectAttempts = 0;
    this.isStarting = false;
    this.status = 'connecting';
    this.emitStatus();
    await this.start();
  }

  async logoutAndReset({ autoReconnect = true } = {}) {
    this.manualLogout = true;
    this.sessionGeneration += 1;
    this.autoScannedChatJids.clear();
    this.pendingHistoryRecoveryByChat.clear();
    this.lastGroupFetchAt = 0;
    this.stopPollingLoop();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const oldSock = this.sock;
    this.sock = null;

    if (oldSock) {
      try {
        await Promise.race([
          oldSock.logout(),
          new Promise((resolve) => setTimeout(resolve, 4000)),
        ]);
      } catch {
        // ignore logout network errors
      }
      try {
        oldSock.end(new Error('Manual logout'));
      } catch {
        // ignore
      }
    }

    this.clearAuthFiles();
    this.db.resetAllData();
    this.me = null;
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.status = 'disconnected';
    this.lastError = null;
    this.emitStatus();
    this.notifyChange('logout-reset');

    if (autoReconnect) {
      // Immediately generate a fresh QR code for re-scanning
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.manualLogout = false;
        this.start().catch(() => {});
      }, 600);
    }
  }

  /**
   * Request an 8-character WhatsApp Pairing Code for linking by phone number
   * (alternative when QR scanning fails on phone).
   */
  async requestPairingCode(rawPhone) {
    let digits = String(rawPhone || '').replace(/[^\d]/g, '');
    if (digits.startsWith('0')) {
      digits = `62${digits.slice(1)}`;
    }
    if (digits.length < 10 || digits.length > 15) {
      throw new Error('Nomor HP tidak valid. Gunakan format seperti 6281234567890 atau 081234567890.');
    }

    if (this.status === 'connected') {
      throw new Error('WhatsApp sudah terhubung. Logout dulu jika ingin ganti akun.');
    }

    // Ensure fresh unregistered socket is running
    if (!this.sock) {
      this.clearAuthFiles();
      await this.start();
      // Give WebSocket a brief moment to complete handshake before sending pairing IQ
      await new Promise((r) => setTimeout(r, 2000));
    }

    if (!this.sock || typeof this.sock.requestPairingCode !== 'function') {
      throw new Error('Koneksi WhatsApp belum siap. Tunggu 3 detik lalu coba lagi.');
    }

    const code = await this.sock.requestPairingCode(digits);
    const formatted = code && code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
    this.pairingCode = formatted;
    this.lastError = null;
    console.log(`[WA] Pairing code untuk ${digits}: ${formatted}`);
    this.emitStatus();
    return formatted;
  }

  async shutdown() {
    this.manualLogout = true;
    this.stopPollingLoop();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch {
        // ignore
      }
      this.sock = null;
    }
  }

  // --- Polling / Periodic Sync Loop (Step 5) ---
  startPollingLoop() {
    this.stopPollingLoop();
    const intervalSec = Math.max(5, Number(this.db.getSetting('poll_interval_seconds', '15')) || 15);
    this.pollTimer = setInterval(() => {
      this.runPeriodicSync('periodic').catch(() => {});
    }, intervalSec * 1000);
  }

  stopPollingLoop() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.initialSyncTimer) {
      clearTimeout(this.initialSyncTimer);
      this.initialSyncTimer = null;
    }
    if (this.autoHistoryScanTimer) {
      clearTimeout(this.autoHistoryScanTimer);
      this.autoHistoryScanTimer = null;
    }
  }

  updatePollInterval(seconds) {
    const clamped = Math.max(5, Math.min(3600, Math.round(Number(seconds) || 15)));
    this.db.setSetting('poll_interval_seconds', String(clamped));
    if (this.status === 'connected') {
      this.startPollingLoop();
    }
    this.emitStatus();
    return clamped;
  }

  async runPeriodicSync(triggerType = 'periodic') {
    if (this.manualLogout) return { skipped: true };
    if (this._activeSyncPromise) {
      if (triggerType === 'manual') {
        return this._activeSyncPromise;
      }
      return { skipped: true };
    }
    this._activeSyncPromise = this._executeSync(triggerType).finally(() => {
      this._activeSyncPromise = null;
    });
    return this._activeSyncPromise;
  }

  async _executeSync(triggerType = 'periodic') {
    if (this.isSyncing || this.manualLogout) return { skipped: true };
    const startedAt = Date.now();
    const gen = this.sessionGeneration;
    const activeSock = this.sock;
    this.isSyncing = true;
    this.emitStatus();

    const isAborted = () =>
      this.manualLogout ||
      gen !== this.sessionGeneration ||
      (activeSock && this.sock !== activeSock);

    let groupsSynced = 0;
    let votesProcessed = 0;
    let notes = [];

    try {
      const statsBefore = this.db.getStats();
      const unnamedPollJidsBefore = new Set(
        this.db
          .listPolls({ includeDemo: false })
          .filter((p) => !p.client_name || p.client_name === p.chat_jid)
          .map((p) => p.chat_jid)
      );

      // 1. Poll WhatsApp participating groups to refresh [Client] names and member PN/LID mappings
      // Throttle periodic groupFetchAllParticipating calls to once per 60s unless initial/manual/unnamed
      const shouldFetchGroups =
        triggerType === 'initial' ||
        triggerType === 'manual' ||
        this.lastGroupFetchAt === 0 ||
        Date.now() - this.lastGroupFetchAt >= 60000 ||
        unnamedPollJidsBefore.size > 0;

      if (activeSock && this.status === 'connected') {
        if (shouldFetchGroups && typeof activeSock.groupFetchAllParticipating === 'function') {
          try {
            this.suppressGroupUpdateEvent = true;
            const groupsMap = await Promise.race([
              activeSock.groupFetchAllParticipating(),
              new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Timeout mengambil daftar grup')), 15000)
              ),
            ]);
            this.suppressGroupUpdateEvent = false;
            if (isAborted()) return { skipped: true };
            const groupsList = Object.values(groupsMap || {});
            this.ingestGroups(groupsList);
            groupsSynced = groupsList.length;
            this.lastGroupFetchAt = Date.now();
          } catch (err) {
            this.suppressGroupUpdateEvent = false;
            if (isAborted()) return { skipped: true };
            notes.push(`groupFetch: ${err.message}`);
          }
        } else {
          groupsSynced = statsBefore.total_groups;
        }

        // Resolve LIDs in existing votes/contacts via Baileys signalRepository.lidMapping when available
        await this.resolveLidMappingsFromSocket();
        if (isAborted()) return { skipped: true };
      } else {
        notes.push('WhatsApp belum terhubung; hanya memproses antrean lokal.');
      }

      // 2. Retry any pending encrypted poll votes waiting for poll secrets
      votesProcessed += this.processPendingPollUpdates();

      if (isAborted()) return { skipped: true };

      // 3. Enrich existing votes with latest contact names & phone numbers
      const enriched = this.db.enrichVotesFromContacts();
      if (enriched > 0) {
        notes.push(`Diperkaya ${enriched} data kontak pembeli.`);
      }

      const statsAfter = this.db.getStats();
      const pollsFound = statsAfter.total_polls;
      this.db.recordSyncRun({
        triggerType,
        startedAt,
        finishedAt: Date.now(),
        status: 'ok',
        groupsSynced,
        pollsFound,
        votesProcessed,
        notes: notes.join(' | ') || 'Sinkronisasi berhasil',
      });

      const resolvedGroupNames =
        unnamedPollJidsBefore.size > 0 &&
        this.db
          .listPolls({ includeDemo: false })
          .some((p) => unnamedPollJidsBefore.has(p.chat_jid) && p.client_name && p.client_name !== p.chat_jid);
      const chatsOrPollsChanged =
        statsAfter.total_chats !== statsBefore.total_chats ||
        statsAfter.total_polls !== statsBefore.total_polls ||
        statsAfter.anchored_groups !== statsBefore.anchored_groups;
      if (
        votesProcessed > 0 ||
        enriched > 0 ||
        triggerType === 'manual' ||
        triggerType === 'initial' ||
        resolvedGroupNames ||
        chatsOrPollsChanged
      ) {
        this.notifyChange(`sync-${triggerType}`);
      } else {
        this.emit('sync', { triggerType, groupsSynced, votesProcessed, finishedAt: Date.now() });
      }

      return { ok: true, groupsSynced, pollsFound, votesProcessed };
    } catch (err) {
      if (isAborted()) return { skipped: true };
      this.db.recordSyncRun({
        triggerType,
        startedAt,
        finishedAt: Date.now(),
        status: 'error',
        groupsSynced,
        pollsFound: 0,
        votesProcessed,
        notes: err.message,
      });
      return { ok: false, error: err.message };
    } finally {
      this.isSyncing = false;
      this.emitStatus();
    }
  }

  handleConnectionOpen(sock) {
    this.reconnectAttempts = 0;
    this.autoScannedChatJids.clear();
    this.pendingHistoryRecoveryByChat.clear();
    this.lastGroupFetchAt = 0;
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.status = 'connected';
    this.lastError = null;

    this.syncMeFromSocket(sock);
    if (!this.me) {
      const user = sock?.user || {};
      const normId = user.id ? jidNormalizedUser(user.id) : '';
      const normLid = user.lid ? jidNormalizedUser(user.lid) : '';
      this.me = {
        id: normId,
        lid: normLid,
        name: user.name || 'Akun WhatsApp',
        phone: extractPhoneNumber(normId),
      };
    }
    console.log(`[WA] Terhubung sebagai ${this.me.name} (${this.me.phone})`);
    this.emitStatus();

    // Start periodic chat/poll polling & trigger initial sync after initial history handshake settles
    this.startPollingLoop();
    const gen = this.sessionGeneration;
    this.initialSyncTimer = setTimeout(() => {
      this.initialSyncTimer = null;
      if (this.manualLogout || gen !== this.sessionGeneration || this.sock !== sock) return;
      this.runPeriodicSync('initial').catch(() => {});
    }, 5000);
  }

  syncMeFromSocket(sock) {
    const user = sock?.user;
    if (!user) return;
    const normId = user.id ? jidNormalizedUser(user.id) : '';
    const normLid = user.lid ? jidNormalizedUser(user.lid) : '';
    if (!normId && !normLid) return;
    this.me = {
      id: normId || this.me?.id || '',
      lid: normLid || this.me?.lid || '',
      name: user.name || this.me?.name || 'Akun WhatsApp',
      phone: extractPhoneNumber(normId || this.me?.id || ''),
    };
  }

  processPendingPollUpdates(pollId = '') {
    let votesProcessed = 0;
    const pending = this.db.listPendingPollUpdates(60, pollId);
    for (const item of pending) {
      const poll = this.db.getPollById(item.poll_id);
      if (!poll || !poll.message_secret_b64) {
        // Don't burn retry attempts while waiting for the poll creation message itself
        continue;
      }

      let creationKey = {};
      try {
        creationKey = JSON.parse(item.creation_key_json || '{}');
      } catch {
        creationKey = {};
      }

      const decrypted = this.tryDecryptVote({
        poll,
        encPayload: Buffer.from(item.enc_payload_b64, 'base64'),
        encIv: Buffer.from(item.enc_iv_b64, 'base64'),
        creationKey,
        voterCandidates: [item.voter_jid, item.voter_lid],
      });

      if (decrypted) {
        const selectedNames = this.mapSelectedHashesToNames(poll, decrypted.selectedOptions || []);
        const res = this.db.replaceVoterSelection({
          pollId: poll.poll_id,
          voterJid: item.voter_jid || item.voter_lid,
          voterLid: item.voter_lid,
          buyerName: item.voter_push_name,
          selectedOptionNames: selectedNames,
          votedAtMs: item.sender_ts_ms,
        });
        votesProcessed += Math.max(1, res.inserted);
        this.db.deletePendingPollUpdate(item.id);
      } else {
        this.db.incrementPendingAttempt(item.id);
      }
    }
    return votesProcessed;
  }

  async resolveLidMappingsFromSocket() {
    const lidMapping = this.sock?.signalRepository?.lidMapping;
    const unresolvedLids = new Set();

    for (const v of this.db.listVotes({ includeDemo: false })) {
      if (v.buyer_phone?.startsWith('LID:')) {
        unresolvedLids.add(`${v.buyer_phone.slice(4)}@lid`);
      } else if (v.voter_jid?.endsWith('@lid')) {
        unresolvedLids.add(v.voter_jid);
      }
    }
    for (const item of this.db.listPendingPollUpdates(60)) {
      if (item.voter_jid?.endsWith('@lid')) unresolvedLids.add(item.voter_jid);
      if (item.voter_lid?.endsWith('@lid')) unresolvedLids.add(item.voter_lid);
    }
    for (const p of this.db.listPolls({ includeDemo: false })) {
      if (p.creator_jid?.endsWith('@lid')) unresolvedLids.add(p.creator_jid);
      if (p.creator_lid?.endsWith('@lid')) unresolvedLids.add(p.creator_lid);
    }

    const resolvedContacts = [];
    for (const lid of unresolvedLids) {
      let pn = null;
      // 1. Try Baileys signalRepository lidMapping
      if (lidMapping && typeof lidMapping.getPNForLID === 'function') {
        try {
          pn = await lidMapping.getPNForLID(lid);
        } catch {
          // ignore
        }
      }
      // 2. Fallback: read persisted reverse mapping file from authDir
      if (!pn && this.authDir) {
        try {
          const lidNum = lid.split('@')[0];
          const revFile = path.join(this.authDir, `lid-mapping-${lidNum}_reverse.json`);
          if (fs.existsSync(revFile)) {
            const parsed = JSON.parse(fs.readFileSync(revFile, 'utf8'));
            if (typeof parsed === 'string' && /^\d{8,}$/.test(parsed)) {
              pn = `${parsed}@s.whatsapp.net`;
            }
          }
        } catch {
          // ignore
        }
      }
      if (pn) {
        const normPn = normalizeJid(pn);
        resolvedContacts.push({
          jid: normPn,
          lid,
          phone: extractPhoneNumber(normPn),
        });
      }
    }

    if (resolvedContacts.length > 0) {
      this.db.runInTransaction(() => {
        for (const c of resolvedContacts) {
          this.db.upsertContact(c);
        }
      });
    }
  }

  async fetchGroupNameIfMissing(chatJid) {
    const activeSock = this.sock;
    const gen = this.sessionGeneration;
    if (
      !activeSock ||
      this.status !== 'connected' ||
      this.manualLogout ||
      typeof activeSock.groupMetadata !== 'function'
    ) {
      return;
    }
    const meta = await activeSock.groupMetadata(chatJid);
    if (this.manualLogout || gen !== this.sessionGeneration || this.sock !== activeSock) return;
    if (meta?.id && meta.subject) {
      this.ingestGroups([meta]);
      this.notifyChange('group-metadata');
    }
  }

  scheduleAutoHistoryScan(delayMs = 4000) {
    if (this.autoHistoryScanTimer) {
      clearTimeout(this.autoHistoryScanTimer);
    }
    const genAtSchedule = this.sessionGeneration;
    this.autoHistoryScanTimer = setTimeout(() => {
      this.autoHistoryScanTimer = null;
      if (this.sessionGeneration !== genAtSchedule || this.manualLogout) return;
      if (this.status !== 'connected' || this.db.getStats().total_polls > 0) return;
      this.scanGroupHistory({ count: 50, onlyUnscanned: true }).catch(() => {});
    }, delayMs);
    this.autoHistoryScanTimer.unref?.();
  }

  requestGroupHistoryRecovery(chatJid, reason = 'missing-poll') {
    const normChat = normalizeJid(chatJid);
    if (!normChat || !isJidGroup(normChat) || this.manualLogout) return;
    if (!this.sock || this.status !== 'connected' || typeof this.sock.fetchMessageHistory !== 'function') return;

    const now = Date.now();
    const lastReq = this.pendingHistoryRecoveryByChat.get(normChat) || 0;
    if (reason === 'new-anchor' && this.autoScannedChatJids.has(normChat)) return;
    if (now - lastReq < 60_000) return;

    this.pendingHistoryRecoveryByChat.set(normChat, now);
    this.autoScannedChatJids.add(normChat);

    const targets = this.db.listChatsWithHistoryAnchor({ onlyGroups: false, chatJid: normChat });
    if (targets.length === 0) return;
    const target = targets[0];
    this.sock
      .fetchMessageHistory(
        50,
        {
          remoteJid: target.jid,
          id: target.oldest_msg_id,
          fromMe: target.oldest_msg_from_me === 1,
        },
        target.oldest_msg_ts
      )
      .catch(() => {});
  }

  async scanGroupHistory({ chatJid = '', count = 50, onlyUnscanned = false } = {}) {
    if (this.isScanningHistory) {
      return { ok: true, skipped: true, requested: 0, message: 'Pemindaian riwayat sedang berjalan.' };
    }
    const activeSock = this.sock;
    if (!activeSock || this.status !== 'connected' || typeof activeSock.fetchMessageHistory !== 'function') {
      throw new Error('WhatsApp belum terhubung untuk memindai riwayat pesan.');
    }

    let targets = this.db.listChatsWithHistoryAnchor({
      onlyGroups: !chatJid,
      chatJid,
    });
    if (onlyUnscanned && !chatJid) {
      targets = targets.filter((t) => !this.autoScannedChatJids.has(t.jid));
    }
    if (targets.length === 0) {
      const totalGroups = this.db.getStats().total_groups;
      return {
        ok: true,
        requested: 0,
        message:
          totalGroups > 0
            ? 'Belum ada grup ber-jangkar (0 dari ' +
              totalGroups +
              ' grup memiliki riwayat pesan). Kirim/tunggu 1 pesan di grup target atau Logout & scan QR ulang.'
            : 'Belum ada pesan jangkar (anchor) di grup ini. Coba kirim/tunggu 1 pesan atau logout & scan QR ulang.',
      };
    }

    const clampedCount = Math.max(10, Math.min(100, Number(count) || 50));
    const gen = this.sessionGeneration;
    const startedAt = Date.now();
    this.isScanningHistory = true;
    this.emitStatus();

    let requested = 0;
    let failed = 0;
    try {
      for (const target of targets) {
        if (this.manualLogout || gen !== this.sessionGeneration || this.sock !== activeSock) {
          break;
        }
        this.autoScannedChatJids.add(target.jid);
        try {
          await activeSock.fetchMessageHistory(
            clampedCount,
            {
              remoteJid: target.jid,
              id: target.oldest_msg_id,
              fromMe: target.oldest_msg_from_me === 1,
            },
            target.oldest_msg_ts
          );
          requested += 1;
        } catch {
          failed += 1;
        }
        if (targets.length > 1) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }

      if (!this.manualLogout && gen === this.sessionGeneration) {
        const stats = this.db.getStats();
        this.db.recordSyncRun({
          triggerType: 'history-scan',
          startedAt,
          finishedAt: Date.now(),
          status: 'ok',
          groupsSynced: requested,
          pollsFound: stats.total_polls,
          votesProcessed: 0,
          notes: `Meminta riwayat (${clampedCount} pesan/grup) untuk ${requested} grup${failed ? `, ${failed} gagal` : ''}`,
        });
        this.emit('sync', { triggerType: 'history-scan', groupsSynced: requested, votesProcessed: 0, finishedAt: Date.now() });
      }

      return {
        ok: true,
        requested,
        failed,
        message: `Permintaan riwayat dikirim ke ${requested} grup. Hasil polling akan muncul otomatis dalam beberapa detik.`,
      };
    } finally {
      this.isScanningHistory = false;
      this.emitStatus();
    }
  }

  // --- Ingestion helpers ---
  ingestContacts(contacts) {
    if (!contacts || contacts.length === 0) return;
    this.db.runInTransaction(() => {
      for (const c of contacts) {
        if (!c) continue;
        const pnJid = c.phoneNumber
          ? normalizeJid(c.phoneNumber)
          : c.id?.endsWith('@s.whatsapp.net')
            ? normalizeJid(c.id)
            : '';
        const lidJid = c.lid
          ? normalizeJid(c.lid)
          : c.id?.endsWith('@lid')
            ? normalizeJid(c.id)
            : '';
        if (!pnJid && !lidJid) continue;
        this.db.upsertContact({
          jid: pnJid || lidJid,
          lid: lidJid,
          phone: pnJid ? extractPhoneNumber(pnJid) : '',
          name: c.name || c.verifiedName || '',
          pushName: c.notify || '',
        });
      }
    });
  }

  ingestGroups(groups) {
    if (!groups || groups.length === 0) return;
    this.db.runInTransaction(() => {
      for (const g of groups) {
        if (!g?.id) continue;
        this.db.upsertChat({
          jid: g.id,
          name: g.subject || g.name || '',
          isGroup: true,
        });

        for (const p of g.participants || []) {
          const pnJid = p.phoneNumber
            ? normalizeJid(p.phoneNumber)
            : p.id?.endsWith('@s.whatsapp.net')
              ? normalizeJid(p.id)
              : '';
          const lidJid = p.lid
            ? normalizeJid(p.lid)
            : p.id?.endsWith('@lid')
              ? normalizeJid(p.id)
              : '';
          if (pnJid || lidJid) {
            this.db.upsertContact({
              jid: pnJid || lidJid,
              lid: lidJid,
              phone: pnJid ? extractPhoneNumber(pnJid) : '',
              name: p.name || '',
              pushName: p.notify || '',
            });
          }
        }
      }
    });
  }

  extractParticipantInfo(key, pushName = '') {
    const remoteJid = normalizeJid(key?.remoteJid || '');
    const isGroup = isJidGroup(remoteJid);
    let primary = '';
    let alt = '';
    const extraCandidates = [];

    if (key?.fromMe && this.me) {
      primary = this.me.id || this.me.lid || normalizeJid(key?.participant || '');
      alt = this.me.lid || normalizeJid(key?.participantAlt || '');
      if (key?.participant) extraCandidates.push(normalizeJid(key.participant));
      if (key?.participantAlt) extraCandidates.push(normalizeJid(key.participantAlt));
    } else if (isGroup) {
      primary = normalizeJid(key?.participant || '');
      alt = normalizeJid(key?.participantAlt || '');
    } else {
      primary = remoteJid;
      alt = normalizeJid(key?.remoteJidAlt || '');
    }

    const allRaw = [primary, alt, ...extraCandidates].filter(Boolean);
    const pnJid = allRaw.find((j) => j.endsWith('@s.whatsapp.net')) || '';
    const lidJid = allRaw.find((j) => j.endsWith('@lid')) || '';

    if (pnJid || lidJid) {
      this.db.upsertContact({
        jid: pnJid || lidJid,
        lid: lidJid,
        phone: pnJid ? extractPhoneNumber(pnJid) : '',
        pushName: key?.fromMe ? this.me?.name || pushName : pushName,
      });
    }

    return {
      voterJid: pnJid || primary || lidJid,
      voterLid: lidJid,
      allCandidates: Array.from(new Set([...allRaw, pnJid, lidJid].filter(Boolean))),
    };
  }

  ingestMessage(
    msg,
    { onlyPollCreations = false, onlyPollUpdates = false, allowHistoryRecovery = false } = {}
  ) {
    if (!msg?.key) return false;

    const effectiveKey =
      msg.key.participant || !msg.participant ? msg.key : { ...msg.key, participant: msg.participant };

    const chatJid = normalizeJid(effectiveKey.remoteJid);
    if (!chatJid || chatJid === 'status@broadcast' || chatJid.endsWith('@newsletter')) return false;

    const isGroup = isJidGroup(chatJid);
    const hadAnchorBefore = allowHistoryRecovery && isGroup ? this.db.hasChatHistoryAnchor(chatJid) : true;

    const msgTsMs = toTimestampMs(msg.messageTimestamp, Date.now());
    if (!onlyPollUpdates && effectiveKey.id && msgTsMs > 0) {
      this.db.recordChatOldestMessage({
        chatJid,
        msgId: effectiveKey.id,
        fromMe: !!effectiveKey.fromMe,
        timestampMs: msgTsMs,
      });
    }

    if (!msg?.message) return false;

    // Record sender pushName even on non-poll messages so buyer names are richer
    const senderInfo = this.extractParticipantInfo(effectiveKey, msg.pushName || '');
    let changed = false;

    // 1. Poll Creation Message
    if (!onlyPollUpdates) {
      const pollCreation = extractPollCreation(msg.message);
      if (pollCreation) {
        const pollId = effectiveKey.id;
        this.db.upsertPoll({
          pollId,
          chatJid,
          pollName: pollCreation.pollName,
          creatorJid: senderInfo.voterJid,
          creatorLid: senderInfo.voterLid,
          messageSecretB64: pollCreation.messageSecretB64,
          options: pollCreation.options,
          rawMessageJson: JSON.stringify(msg.message),
          selectableCount: pollCreation.selectableCount,
          createdAt: msgTsMs,
        });

        this.db.logMessage({
          msgId: pollId,
          chatJid,
          senderJid: senderInfo.voterJid,
          msgType: 'poll_creation',
          summary: `Polling baru: "${pollCreation.pollName}" (${pollCreation.options.length} opsi)`,
          timestampMs: msgTsMs,
        });
        console.log(`[WA] Polling terdeteksi: "${pollCreation.pollName}" di ${chatJid}`);
        changed = true;

        // If historical poll message already carries pre-decrypted pollUpdates, ingest them!
        if (Array.isArray(msg.pollUpdates) && msg.pollUpdates.length > 0) {
          for (const pu of msg.pollUpdates) {
            if (this.ingestPreDecryptedPollUpdate(pollId, effectiveKey, pu)) {
              changed = true;
            }
          }
        }

        // Immediately retry any out-of-order votes that arrived before this poll creation
        if (this.processPendingPollUpdates(pollId) > 0) {
          this.db.enrichVotesFromContacts();
        }

        // Fetch group metadata if this group doesn't have a readable name yet
        if (isGroup && !this.db.getChatName(chatJid)) {
          this.fetchGroupNameIfMissing(chatJid).catch(() => {});
        }
      }
    }

    // 2. Poll Update (Vote) Message
    if (!onlyPollCreations) {
      const pollUpdate = extractPollUpdate(msg.message);
      if (pollUpdate?.pollCreationMessageKey?.id) {
        const creationKey = pollUpdate.pollCreationMessageKey;
        const pollId = creationKey.id;
        const senderTsMs = toTimestampMs(pollUpdate.senderTimestampMs, msgTsMs);
        const encPayload = toBuffer(pollUpdate.vote?.encPayload);
        const encIv = toBuffer(pollUpdate.vote?.encIv);

        const poll = this.db.getPollById(pollId);
        const voterPushName = effectiveKey.fromMe ? this.me?.name || msg.pushName || '' : msg.pushName || '';

        if (poll && poll.message_secret_b64 && encPayload && encIv) {
          const decrypted = this.tryDecryptVote({
            poll,
            encPayload,
            encIv,
            creationKey,
            voterCandidates: senderInfo.allCandidates,
          });

          if (decrypted) {
            const selectedNames = this.mapSelectedHashesToNames(poll, decrypted.selectedOptions || []);
            this.db.replaceVoterSelection({
              pollId,
              voterJid: senderInfo.voterJid,
              voterLid: senderInfo.voterLid,
              buyerName: voterPushName,
              selectedOptionNames: selectedNames,
              votedAtMs: senderTsMs,
            });
            this.db.logMessage({
              msgId: effectiveKey.id || `${pollId}_${senderInfo.voterJid}_${senderTsMs}`,
              chatJid,
              senderJid: senderInfo.voterJid,
              msgType: 'poll_vote',
              summary: `Vote pada "${poll.poll_name}": ${selectedNames.length ? selectedNames.join(', ') : '(batal pilih)'}`,
              timestampMs: senderTsMs,
            });
            changed = true;
          } else {
            // Queue for retry once LID/PN mapping or creator info resolves
            this.db.enqueuePendingPollUpdate({
              pollId,
              msgId: effectiveKey.id || `${pollId}_${senderTsMs}`,
              chatJid,
              voterJid: senderInfo.voterJid,
              voterLid: senderInfo.voterLid,
              voterPushName,
              encPayloadB64: encPayload.toString('base64'),
              encIvB64: encIv.toString('base64'),
              senderTsMs,
              creationKey,
            });
          }
        } else if (encPayload && encIv) {
          // Poll creation message hasn't arrived yet; queue for periodic polling worker
          this.db.enqueuePendingPollUpdate({
            pollId,
            msgId: effectiveKey.id || `${pollId}_${senderTsMs}`,
            chatJid,
            voterJid: senderInfo.voterJid,
            voterLid: senderInfo.voterLid,
            voterPushName,
            encPayloadB64: encPayload.toString('base64'),
            encIvB64: encIv.toString('base64'),
            senderTsMs,
            creationKey,
          });
          if (allowHistoryRecovery && isGroup) {
            this.requestGroupHistoryRecovery(chatJid, 'missing-poll');
          }
        }
      }
    }

    // If a live group message just established the first anchor for a group without polls, auto-scan its recent history once
    if (allowHistoryRecovery && isGroup && !hadAnchorBefore && this.db.hasChatHistoryAnchor(chatJid)) {
      const hasPollInGroup = this.db.listPolls({ includeDemo: false }).some((p) => p.chat_jid === chatJid);
      if (!hasPollInGroup) {
        this.requestGroupHistoryRecovery(chatJid, 'new-anchor');
      }
    }

    return changed;
  }

  ingestPreDecryptedPollUpdate(pollId, pollKey, pollUpdateItem) {
    const poll = this.db.getPollById(pollId);
    if (!poll || !pollUpdateItem?.vote?.selectedOptions) return false;

    const updateKey = pollUpdateItem.pollUpdateMessageKey || {};
    const voterInfo = this.extractParticipantInfo(
      {
        remoteJid: updateKey.remoteJid || pollKey?.remoteJid || poll.chat_jid,
        remoteJidAlt: updateKey.remoteJidAlt,
        fromMe: updateKey.fromMe,
        participant: updateKey.participant,
        participantAlt: updateKey.participantAlt,
      },
      ''
    );

    const selectedNames = this.mapSelectedHashesToNames(
      poll,
      pollUpdateItem.vote.selectedOptions || []
    );
    const tsMs = toTimestampMs(pollUpdateItem.senderTimestampMs, Date.now());

    this.db.replaceVoterSelection({
      pollId,
      voterJid: voterInfo.voterJid,
      voterLid: voterInfo.voterLid,
      selectedOptionNames: selectedNames,
      votedAtMs: tsMs,
    });
    return true;
  }

  tryDecryptVote({ poll, encPayload, encIv, creationKey, voterCandidates = [] }) {
    const pollEncKey = Buffer.from(poll.message_secret_b64, 'base64');
    if (pollEncKey.length === 0) return null;

    const creatorSet = new Set();
    const addCreator = (j) => {
      const n = normalizeJid(j);
      if (n) {
        creatorSet.add(n);
        const c = this.db.resolveContact(n, n);
        if (c?.jid) creatorSet.add(c.jid);
        if (c?.lid) creatorSet.add(c.lid);
      }
    };

    if (creationKey?.fromMe && this.me) {
      addCreator(this.me.id);
      addCreator(this.me.lid);
    }
    addCreator(creationKey?.participant);
    addCreator(creationKey?.participantAlt);
    addCreator(poll.creator_jid);
    addCreator(poll.creator_lid);
    if (!isJidGroup(poll.chat_jid)) {
      addCreator(poll.chat_jid);
    }
    if (this.me) {
      addCreator(this.me.id);
      addCreator(this.me.lid);
    }

    const voterSet = new Set();
    const addVoter = (j) => {
      const n = normalizeJid(j);
      if (n) {
        voterSet.add(n);
        const c = this.db.resolveContact(n, n);
        if (c?.jid) voterSet.add(c.jid);
        if (c?.lid) voterSet.add(c.lid);
      }
    };
    for (const vc of voterCandidates) addVoter(vc);
    if (this.me) {
      addVoter(this.me.id);
      addVoter(this.me.lid);
    }

    for (const pollCreatorJid of creatorSet) {
      for (const voterJid of voterSet) {
        try {
          const decoded = decryptPollVote(
            { encPayload, encIv },
            {
              pollEncKey,
              pollCreatorJid,
              pollMsgId: poll.poll_id,
              voterJid,
            }
          );
          if (decoded) return decoded;
        } catch {
          // Try next PN/LID combination
        }
      }
    }
    return null;
  }

  mapSelectedHashesToNames(poll, selectedOptions) {
    const hashMap = new Map();
    for (const opt of poll.options || []) {
      const name = opt?.optionName || '';
      const hashHex =
        opt?.hashHex ||
        crypto.createHash('sha256').update(Buffer.from(name)).digest('hex');
      hashMap.set(hashHex.toLowerCase(), name);
    }

    const results = [];
    for (const optHash of selectedOptions || []) {
      const buf = toBuffer(optHash);
      if (!buf) continue;
      const hex = buf.toString('hex').toLowerCase();
      results.push(hashMap.get(hex) || `Opsi (${hex.slice(0, 8)})`);
    }
    return results;
  }

  notifyChange(reason) {
    this.emit('data', { reason, at: Date.now() });
    try {
      this.onDataChanged(reason);
    } catch {
      // ignore
    }
  }
}
