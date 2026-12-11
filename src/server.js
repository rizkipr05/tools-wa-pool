import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { AppDatabase } from './db.js';
import { generateExcelBuffer, saveLatestExcelSnapshot } from './excel.js';
import { formatVoteTime } from './parser.js';
import { WhatsAppService } from './whatsapp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export function createApp({
  dbPath = path.join(ROOT_DIR, 'data', 'wa-poll.db'),
  authDir = path.join(ROOT_DIR, 'data', 'wa-auth'),
  exportDir = path.join(ROOT_DIR, 'data', 'exports'),
  autoConnectWhatsApp = true,
} = {}) {
  const db = new AppDatabase(dbPath);
  const sseClients = new Set();
  let latestExportMeta = null;
  let exportDebounceTimer = null;

  function broadcast(eventName, payload) {
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(data);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  async function regenerateAutoExcel(reason = 'auto') {
    try {
      const meta = await saveLatestExcelSnapshot({ db, exportDir, includeDemo: true });
      latestExportMeta = { ...meta, reason };
      broadcast('export', latestExportMeta);
      return latestExportMeta;
    } catch (err) {
      return { error: err.message };
    }
  }

  function scheduleAutoExcel(reason) {
    if (db.getSetting('auto_export_enabled', 'true') !== 'true') return;
    if (exportDebounceTimer) clearTimeout(exportDebounceTimer);
    exportDebounceTimer = setTimeout(() => {
      exportDebounceTimer = null;
      regenerateAutoExcel(reason).catch(() => {});
    }, 500);
  }

  function clearExportSnapshot() {
    if (exportDebounceTimer) {
      clearTimeout(exportDebounceTimer);
      exportDebounceTimer = null;
    }
    latestExportMeta = null;
    try {
      if (fs.existsSync(exportDir)) {
        for (const entry of fs.readdirSync(exportDir)) {
          if (entry.endsWith('.xlsx')) {
            fs.rmSync(path.join(exportDir, entry), { force: true });
          }
        }
      }
    } catch {
      // ignore cleanup error
    }
    broadcast('export', { cleared: true });
  }

  const wa = new WhatsAppService({
    db,
    authDir,
    onDataChanged: (reason) => {
      if (reason === 'logout-reset') {
        clearExportSnapshot();
      } else if (db.getStats().total_votes > 0 || reason === 'delete-vote' || reason === 'rename-client') {
        scheduleAutoExcel(reason);
      }
      broadcast('data', { reason, stats: db.getStats(), at: Date.now() });
    },
  });

  wa.on('status', (status) => {
    broadcast('status', status);
  });

  wa.on('sync', (syncInfo) => {
    broadcast('sync', { ...syncInfo, stats: db.getStats() });
  });

  const app = express();
  app.use(cors());
  app.use(express.json());
  app.use(express.static(path.join(ROOT_DIR, 'public')));

  // --- SSE Realtime Stream ---
  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    sseClients.add(res);
    res.write(`event: status\ndata: ${JSON.stringify(wa.getStatus())}\n\n`);
    res.write(
      `event: init\ndata: ${JSON.stringify({
        stats: db.getStats(),
        latestExport: latestExportMeta,
      })}\n\n`
    );

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  // --- Status & WhatsApp Controls ---
  app.get('/api/status', (_req, res) => {
    res.json({
      whatsapp: wa.getStatus(),
      stats: db.getStats(),
      settings: db.getAllSettings(),
      latestExport: latestExportMeta,
    });
  });

  app.post('/api/wa/connect', async (_req, res) => {
    try {
      wa.refreshQr().catch(() => {});
      res.json({ ok: true, whatsapp: wa.getStatus() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/wa/pairing-code', async (req, res) => {
    try {
      const { phoneNumber } = req.body || {};
      const code = await wa.requestPairingCode(phoneNumber);
      res.json({ ok: true, pairingCode: code, whatsapp: wa.getStatus() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/wa/logout', async (_req, res) => {
    try {
      await wa.logoutAndReset({ autoReconnect: autoConnectWhatsApp });
      res.json({ ok: true, whatsapp: wa.getStatus(), stats: db.getStats() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/wa/sync', async (_req, res) => {
    try {
      const result = await wa.runPeriodicSync('manual');
      res.json({ ok: true, result, stats: db.getStats() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/wa/scan-history', async (req, res) => {
    try {
      const { chatJid = '', count = 50 } = req.body || {};
      const result = await wa.scanGroupHistory({ chatJid, count });
      res.json({ ok: true, result, stats: db.getStats() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // --- Polls, Votes, Summary & Logs ---
  app.get('/api/polls', (req, res) => {
    const includeDemo = req.query.includeDemo !== 'false';
    const selectedGroupJids = db.getSelectedGroupJids();
    let polls = db.listPolls({ includeDemo });
    if (selectedGroupJids.length > 0 && req.query.ignoreGroupFilter !== 'true') {
      const selSet = new Set(selectedGroupJids);
      polls = polls.filter((p) => p.is_demo === 1 || selSet.has(p.chat_jid));
    }
    res.json({
      polls,
      chats: db.listChats(),
      selectedGroupJids,
    });
  });

  app.patch('/api/polls/:pollId', (req, res) => {
    const { pollId } = req.params;
    const { clientName } = req.body || {};
    if (!clientName || !String(clientName).trim()) {
      return res.status(400).json({ ok: false, error: 'clientName wajib diisi' });
    }
    db.updatePollClientName(pollId, clientName);
    scheduleAutoExcel('rename-client');
    broadcast('data', { reason: 'rename-client', stats: db.getStats(), at: Date.now() });
    res.json({ ok: true });
  });

  app.get('/api/votes', (req, res) => {
    const timeZone = db.getSetting('timezone', 'Asia/Jakarta');
    const pollId = String(req.query.pollId || '');
    const chatJid = String(req.query.chatJid || '');
    const search = String(req.query.search || '');
    const includeDemo = req.query.includeDemo !== 'false';
    const chatJids = chatJid || pollId ? [] : db.getSelectedGroupJids();

    const rows = db.listVotes({ pollId, chatJid, chatJids, search, includeDemo }).map((r) => {
      const waktu = formatVoteTime(r.voted_at, timeZone);
      return {
        ...r,
        hari: waktu.hari,
        jam: waktu.jam,
        waktu_lengkap: waktu.waktuLengkap,
      };
    });

    res.json({
      votes: rows,
      total: rows.length,
      totalQty: rows.reduce((sum, r) => sum + (Number(r.qty) || 0), 0),
    });
  });

  app.delete('/api/votes/:id', (req, res) => {
    db.deleteVote(req.params.id);
    scheduleAutoExcel('delete-vote');
    broadcast('data', { reason: 'delete-vote', stats: db.getStats(), at: Date.now() });
    res.json({ ok: true });
  });

  app.get('/api/summary', (req, res) => {
    const pollId = String(req.query.pollId || '');
    const chatJid = String(req.query.chatJid || '');
    const includeDemo = req.query.includeDemo !== 'false';
    const chatJids = chatJid || pollId ? [] : db.getSelectedGroupJids();
    res.json({ summary: db.getVoteSummary({ pollId, chatJid, chatJids, includeDemo }) });
  });

  app.get('/api/logs', (_req, res) => {
    res.json({
      syncRuns: db.listSyncRuns(20),
      messages: db.listRecentMessages(30),
    });
  });

  // --- Settings ---
  app.get('/api/settings', (_req, res) => {
    res.json({ settings: db.getAllSettings() });
  });

  app.put('/api/settings', (req, res) => {
    const body = req.body || {};
    if (body.poll_interval_seconds !== undefined) {
      wa.updatePollInterval(body.poll_interval_seconds);
    }
    if (body.auto_export_enabled !== undefined) {
      db.setSetting('auto_export_enabled', body.auto_export_enabled ? 'true' : 'false');
    }
    if (body.timezone) {
      db.setSetting('timezone', String(body.timezone));
    }
    if (body.client_label_mode) {
      db.setSetting('client_label_mode', String(body.client_label_mode));
    }
    if (Array.isArray(body.selected_group_jids)) {
      db.setSetting('selected_group_jids', JSON.stringify(body.selected_group_jids));
      broadcast('data', { reason: 'group-filter-updated', stats: db.getStats(), at: Date.now() });
    }
    scheduleAutoExcel('settings-updated');
    res.json({ ok: true, settings: db.getAllSettings() });
  });

  // --- Excel Auto-Generate & Download ---
  app.post('/api/export/regenerate', async (_req, res) => {
    const meta = await regenerateAutoExcel('manual');
    res.json({ ok: !meta.error, latestExport: meta });
  });

  app.get('/api/export/excel', async (req, res) => {
    try {
      const pollId = String(req.query.pollId || '');
      const chatJid = String(req.query.chatJid || '');
      const search = String(req.query.search || '');
      const includeDemo = req.query.includeDemo !== 'false';

      const { buffer } = await generateExcelBuffer({
        db,
        pollId,
        chatJid,
        search,
        includeDemo,
      });

      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const filename = `hasil-polling-wa-${stamp}.xlsx`;

      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(buffer);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // --- Demo Data Helpers (optional testing before scanning QR) ---
  app.post('/api/demo/seed', async (_req, res) => {
    db.seedDemoData();
    const meta = await regenerateAutoExcel('demo-seed');
    broadcast('data', { reason: 'demo-seed', stats: db.getStats(), at: Date.now() });
    res.json({ ok: true, stats: db.getStats(), latestExport: meta });
  });

  app.delete('/api/demo/clear', async (_req, res) => {
    db.clearDemoData();
    const meta = await regenerateAutoExcel('demo-clear');
    broadcast('data', { reason: 'demo-clear', stats: db.getStats(), at: Date.now() });
    res.json({ ok: true, stats: db.getStats(), latestExport: meta });
  });

  if (autoConnectWhatsApp) {
    wa.start().catch(() => {});
  }

  return { app, db, wa, regenerateAutoExcel };
}

// Start standalone HTTP server when executed directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const PORT = Number(process.env.PORT) || 3000;
  const { app, wa, db } = createApp({ autoConnectWhatsApp: true });

  const server = app.listen(PORT, () => {
    console.log(`\n=========================================================`);
    console.log(`  WA Poll to Excel Dashboard berjalan di:`);
    console.log(`  -> http://localhost:${PORT}`);
    console.log(`=========================================================\n`);
  });

  server.on('error', async (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n[ERROR] Port ${PORT} sedang dipakai proses lain. Hentikan proses lama dulu atau jalankan dengan PORT=4000 npm start.\n`);
    } else {
      console.error(`\n[ERROR] Gagal menjalankan server: ${err.message}\n`);
    }
    await wa.shutdown().catch(() => {});
    db.close();
    process.exit(1);
  });

  let shuttingDown = false;
  const gracefulShutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\nMenutup server & sesi WhatsApp...');
    await wa.shutdown();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on('SIGINT', gracefulShutdown);
  process.on('SIGTERM', gracefulShutdown);
  process.on('SIGTSTP', gracefulShutdown);
}
