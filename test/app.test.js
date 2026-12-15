import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { proto } from '@whiskeysockets/baileys';
import ExcelJS from 'exceljs';
import { AppDatabase } from '../src/db.js';
import { generateExcelBuffer } from '../src/excel.js';
import { extractPhoneNumber, formatVoteTime, parseOptionQty } from '../src/parser.js';
import { createApp } from '../src/server.js';
import { WhatsAppService } from '../src/whatsapp.js';

// Helper that encrypts a PollVoteMessage using the exact WhatsApp/Baileys spec
function encryptMockPollVote({ pollEncKey, pollCreatorJid, pollMsgId, voterJid, selectedOptions }) {
  const sign = Buffer.concat([
    Buffer.from(pollMsgId),
    Buffer.from(pollCreatorJid),
    Buffer.from(voterJid),
    Buffer.from('Poll Vote'),
    Buffer.from([1]),
  ]);
  const key0 = crypto.createHmac('sha256', Buffer.alloc(32)).update(pollEncKey).digest();
  const encKey = crypto.createHmac('sha256', key0).update(sign).digest();
  const encIv = crypto.randomBytes(12);
  const aad = Buffer.from(`${pollMsgId}\u0000${voterJid}`);

  const payload = proto.Message.PollVoteMessage.encode({
    selectedOptions: selectedOptions.map((opt) =>
      crypto.createHash('sha256').update(Buffer.from(opt)).digest()
    ),
  }).finish();

  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, encIv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
  return { encPayload: encrypted, encIv };
}

test('parseOptionQty parses common Indonesian qty patterns without confusing prices/weights', () => {
  assert.deepEqual(
    { clean: parseOptionQty('Nasi Ayam Geprek x2').cleanOption, qty: parseOptionQty('Nasi Ayam Geprek x2').qty },
    { clean: 'Nasi Ayam Geprek', qty: 2 }
  );
  assert.deepEqual(
    { clean: parseOptionQty('3x Es Teh Manis').cleanOption, qty: parseOptionQty('3x Es Teh Manis').qty },
    { clean: 'Es Teh Manis', qty: 3 }
  );
  assert.deepEqual(
    { clean: parseOptionQty('Nastar Premium (4)').cleanOption, qty: parseOptionQty('Nastar Premium (4)').qty },
    { clean: 'Nastar Premium', qty: 4 }
  );
  assert.deepEqual(
    { clean: parseOptionQty('Putri Salju - 5 box').cleanOption, qty: parseOptionQty('Putri Salju - 5 box').qty },
    { clean: 'Putri Salju', qty: 5 }
  );
  assert.deepEqual(
    { clean: parseOptionQty('Paket Komplit qty: 6').cleanOption, qty: parseOptionQty('Paket Komplit qty: 6').qty },
    { clean: 'Paket Komplit', qty: 6 }
  );
  // Price and weight should NOT be mistaken for Qty -> default 1
  assert.equal(parseOptionQty('Kopi Arabika 250gr Rp 45.000').qty, 1);
  assert.equal(parseOptionQty('Bakso Urat Spesial').qty, 1);
});

test('extractPhoneNumber and formatVoteTime format cleanly', () => {
  assert.equal(extractPhoneNumber('6281234567890:12@s.whatsapp.net'), '6281234567890');
  assert.equal(extractPhoneNumber('99887766@lid'), 'LID:99887766');

  const formatted = formatVoteTime(Date.UTC(2026, 11, 4, 1, 15, 30), 'Asia/Jakarta');
  assert.match(formatted.hari, /Jumat/);
  assert.match(formatted.jam, /08:15:30/);
  assert.match(formatted.waktuLengkap, /Jumat.*08:15:30/);
});

test('WhatsAppService decrypts native poll votes (including out-of-order retry via periodic sync)', async () => {
  const db = new AppDatabase(':memory:');
  const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-poll-auth-'));
  const wa = new WhatsAppService({ db, authDir: tmpAuth });

  const chatJid = '120363111222333@g.us';
  const creatorJid = '6281111111111@s.whatsapp.net';
  const voterJid = '6282222222222@s.whatsapp.net';
  const pollId = 'POLL_REAL_001';
  const pollEncKey = crypto.randomBytes(32);

  db.upsertChat({ jid: chatJid, name: 'Grup PO Kue', isGroup: true });

  // Simulate out-of-order arrival: pollUpdateMessage arrives BEFORE pollCreationMessage
  const encryptedVote = encryptMockPollVote({
    pollEncKey,
    pollCreatorJid: creatorJid,
    pollMsgId: pollId,
    voterJid,
    selectedOptions: ['Nastar x2', 'Kastengel (3)'],
  });

  wa.ingestMessage({
    key: { id: 'VOTE_MSG_1', remoteJid: chatJid, participant: voterJid, fromMe: false },
    pushName: 'Rina Pembeli',
    messageTimestamp: 1796346930,
    message: {
      pollUpdateMessage: {
        pollCreationMessageKey: { id: pollId, remoteJid: chatJid, participant: creatorJid, fromMe: false },
        vote: encryptedVote,
        senderTimestampMs: 1796346930000,
      },
    },
  });

  // Should be queued in pending_poll_updates
  assert.equal(db.listPendingPollUpdates().length, 1);
  assert.equal(db.listVotes().length, 0);

  // Now pollCreationMessage arrives
  wa.ingestMessage({
    key: { id: pollId, remoteJid: chatJid, participant: creatorJid, fromMe: false },
    pushName: 'Admin Toko',
    messageTimestamp: 1796346000,
    message: {
      messageContextInfo: { messageSecret: pollEncKey },
      pollCreationMessageV3: {
        name: 'PO Batch 2',
        options: [{ optionName: 'Nastar x2' }, { optionName: 'Kastengel (3)' }],
        selectableOptionsCount: 0,
      },
    },
  });

  // Periodic sync retries pending updates and decrypts them
  const syncRes = await wa.runPeriodicSync('periodic');
  assert.equal(syncRes.ok, true);
  assert.equal(db.listPendingPollUpdates().length, 0);

  const votes = db.listVotes();
  assert.equal(votes.length, 2);
  assert.equal(votes[0].client_name, 'Grup PO Kue');
  assert.equal(votes[0].buyer_name, 'Rina Pembeli');
  assert.equal(votes[0].buyer_phone, '6282222222222');

  const totalQty = votes.reduce((acc, v) => acc + v.qty, 0);
  assert.equal(totalQty, 5); // 2 + 3

  db.close();
  fs.rmSync(tmpAuth, { recursive: true, force: true });
});

test('Excel generator produces valid .xlsx with requested columns and summary sheet', async () => {
  const db = new AppDatabase(':memory:');
  db.seedDemoData();

  const { buffer, rowCount } = await generateExcelBuffer({ db });
  assert.equal(rowCount, 7);
  assert.ok(buffer.length > 2000);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);

  const ws1 = wb.getWorksheet('Hasil Polling WA');
  const ws2 = wb.getWorksheet('Rekap per Opsi');
  assert.ok(ws1, 'Sheet Hasil Polling WA harus ada');
  assert.ok(ws2, 'Sheet Rekap per Opsi harus ada');

  // Verify header columns in row 4
  const headers = [];
  ws1.getRow(4).eachCell((cell) => headers.push(cell.value));
  assert.deepEqual(headers, [
    'No',
    'Client',
    'Nama Polling',
    'Nama Pembeli',
    'No HP Pembeli',
    'Opsi yang Dipilih beserta Qty',
    'Qty',
    'Waktu Vote (Hari & Jam)',
    'Jam',
  ]);

  // Verify phone cell is text formatted and first data row populated
  const firstPhoneCell = ws1.getRow(5).getCell(5);
  assert.equal(firstPhoneCell.numFmt, '@');
  assert.match(String(firstPhoneCell.value), /^628/);

  // Verify SUM formula in total row (row 5 + 7 = row 12)
  const totalQtyCell = ws1.getRow(12).getCell(7);
  assert.equal(totalQtyCell.value.formula, 'SUM(G5:G11)');

  db.close();
});

test('Express API serves status, demo seed, votes, rename client, and Excel download', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-poll-api-'));
  const { app, db } = createApp({
    dbPath: path.join(tmpDir, 'test.db'),
    authDir: path.join(tmpDir, 'auth'),
    exportDir: path.join(tmpDir, 'exports'),
    autoConnectWhatsApp: false,
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const seedRes = await fetch(`${baseUrl}/api/demo/seed`, { method: 'POST' });
    assert.equal(seedRes.status, 200);
    const seedJson = await seedRes.json();
    assert.equal(seedJson.ok, true);
    assert.equal(seedJson.stats.total_votes, 7);

    // Auto-generated Excel snapshot should exist on disk
    assert.equal(fs.existsSync(path.join(tmpDir, 'exports', 'latest-polling-wa.xlsx')), true);

    const votesRes = await fetch(`${baseUrl}/api/votes`);
    const votesJson = await votesRes.json();
    assert.equal(votesJson.total, 7);
    assert.ok(votesJson.votes[0].waktu_lengkap);

    // Rename [Client] label
    const patchRes = await fetch(`${baseUrl}/api/polls/DEMO_POLL_001`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientName: 'PT Catering Maju' }),
    });
    assert.equal(patchRes.status, 200);

    // Download Excel via HTTP
    const xlRes = await fetch(`${baseUrl}/api/export/excel`);
    assert.equal(xlRes.status, 200);
    assert.match(
      xlRes.headers.get('content-type') || '',
      /spreadsheetml\.sheet/
    );
    const xlBuf = Buffer.from(await xlRes.arrayBuffer());
    assert.equal(xlBuf.subarray(0, 2).toString('utf8'), 'PK'); // ZIP/XLSX magic bytes

    // Logout should wipe all data and remove auto-export snapshot
    const logoutRes = await fetch(`${baseUrl}/api/wa/logout`, { method: 'POST' });
    assert.equal(logoutRes.status, 200);
    const logoutJson = await logoutRes.json();
    assert.equal(logoutJson.ok, true);
    assert.equal(logoutJson.stats.total_polls, 0);
    assert.equal(logoutJson.stats.total_votes, 0);
    assert.equal(logoutJson.stats.total_groups, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, 'exports', 'latest-polling-wa.xlsx')), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('enrichVotesFromContacts resolves LID to contact name or phone fallback', () => {
  const db = new AppDatabase(':memory:');
  db.upsertChat({ jid: '120363999@g.us', name: 'Grup Test', isGroup: true });
  db.upsertPoll({
    pollId: 'POLL_LID_1',
    chatJid: '120363999@g.us',
    pollName: 'Test LID',
    options: [{ optionName: 'ikut' }],
  });

  // Votes initially recorded with only LID
  db.replaceVoterSelection({
    pollId: 'POLL_LID_1',
    voterJid: '11111111111@lid',
    voterLid: '11111111111@lid',
    selectedOptionNames: ['ikut'],
  });
  db.replaceVoterSelection({
    pollId: 'POLL_LID_1',
    voterJid: '22222222222@lid',
    voterLid: '22222222222@lid',
    selectedOptionNames: ['ikut'],
  });

  // Contact 1 has phone + name; Contact 2 has phone only (no name/push_name)
  db.upsertContact({
    jid: '628111111111@s.whatsapp.net',
    lid: '11111111111@lid',
    phone: '628111111111',
    name: 'Syifa',
  });
  db.upsertContact({
    jid: '628222222222@s.whatsapp.net',
    lid: '22222222222@lid',
    phone: '628222222222',
  });

  const updated = db.enrichVotesFromContacts();
  assert.equal(updated, 2);

  const votes = db.listVotes();
  const v1 = votes.find((v) => v.voter_jid === '11111111111@lid');
  const v2 = votes.find((v) => v.voter_jid === '22222222222@lid');
  assert.equal(v1.buyer_name, 'Syifa');
  assert.equal(v1.buyer_phone, '628111111111');
  assert.equal(v2.buyer_name, '628222222222');
  assert.equal(v2.buyer_phone, '628222222222');

  // Later when push_name arrives for Contact 2, buyer_name upgrades from phone to push_name
  db.upsertContact({
    jid: '628222222222@s.whatsapp.net',
    lid: '22222222222@lid',
    pushName: 'Budi',
  });
  assert.equal(db.enrichVotesFromContacts(), 1);
  const v2After = db.listVotes().find((v) => v.voter_jid === '22222222222@lid');
  assert.equal(v2After.buyer_name, 'Budi');

  db.close();
});

test('logoutAndReset wipes polls, chats, contacts, logs, sync_runs, and blocks in-flight sync', async () => {
  const db = new AppDatabase(':memory:');
  const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-poll-reset-'));
  const wa = new WhatsAppService({ db, authDir: tmpAuth });

  // Simulate an active socket whose groupFetchAllParticipating resolves AFTER logout
  let resolveFetch;
  const mockSock = {
    groupFetchAllParticipating: () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    logout: async () => {},
    end: () => {},
  };
  wa.sock = mockSock;
  wa.status = 'connected';

  // Seed some data including chats, contacts, poll (V5), messages_log, sync_runs
  db.upsertChat({ jid: '120363888@g.us', name: 'Grup Lama', isGroup: true });
  db.upsertChat({ jid: '62899999999@s.whatsapp.net', name: '', isGroup: false });
  db.upsertContact({ jid: '62899999999@s.whatsapp.net', phone: '62899999999', name: 'Kontak Pribadi' });
  const chatsBefore = db.listChats();
  assert.equal(chatsBefore.find((c) => c.jid === '62899999999@s.whatsapp.net')?.name, 'Kontak Pribadi');

  wa.ingestMessage({
    key: { id: 'POLL_V5_1', remoteJid: '120363888@g.us', participant: '6281111@s.whatsapp.net', fromMe: false },
    messageTimestamp: 1796346000,
    message: {
      pollCreationMessageV5: {
        name: 'Polling V5 Test',
        options: [{ optionName: 'Opsi A x2' }],
        selectableOptionsCount: 1,
      },
    },
  });
  assert.equal(db.listPolls().length, 1);
  assert.equal(db.listRecentMessages().length, 1);

  // Start an in-flight sync, then logout before it finishes
  const syncPromise = wa.runPeriodicSync('periodic');
  await wa.logoutAndReset({ autoReconnect: false });
  resolveFetch({
    '120363777@g.us': { id: '120363777@g.us', subject: 'Grup Hantu', participants: [] },
  });
  const syncRes = await syncPromise;
  assert.equal(syncRes.skipped, true);

  // Everything must remain completely empty after logout
  const stats = db.getStats();
  assert.equal(stats.total_polls, 0);
  assert.equal(stats.total_votes, 0);
  assert.equal(stats.total_groups, 0);
  assert.equal(stats.total_chats, 0);
  assert.equal(db.listChats().length, 0);
  assert.equal(db.listRecentMessages().length, 0);
  assert.equal(db.listSyncRuns().length, 0);
  assert.deepEqual(db.getSelectedGroupJids(), []);

  db.close();
  fs.rmSync(tmpAuth, { recursive: true, force: true });
});

test('WhatsAppService tracks oldest message anchor and requests on-demand group history', async () => {
  const db = new AppDatabase(':memory:');
  const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-poll-scan-'));
  const wa = new WhatsAppService({ db, authDir: tmpAuth });

  const chatJid = '120363555666777@g.us';
  db.upsertChat({ jid: chatJid, name: 'Grup PO Aktif', isGroup: true });

  // Newer message arrives first, then older message
  wa.ingestMessage({
    key: { id: 'MSG_NEW', remoteJid: chatJid, fromMe: false },
    messageTimestamp: 1796383000,
    message: { conversation: 'halo' },
  });
  wa.ingestMessage({
    key: { id: 'MSG_OLD', remoteJid: chatJid, fromMe: true },
    messageTimestamp: 1796381000,
    message: { conversation: 'pesan lama' },
  });

  const chats = db.listChats();
  assert.equal(chats.find((c) => c.jid === chatJid)?.has_history_anchor, 1);

  const calls = [];
  wa.sock = {
    fetchMessageHistory: async (count, key, ts) => {
      calls.push({ count, key, ts });
      return 'req-1';
    },
  };
  wa.status = 'connected';

  const res = await wa.scanGroupHistory({ chatJid, count: 50 });
  assert.equal(res.ok, true);
  assert.equal(res.requested, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].count, 50);
  assert.deepEqual(calls[0].key, { remoteJid: chatJid, id: 'MSG_OLD', fromMe: true });
  assert.equal(calls[0].ts, 1796381000000);

  db.close();
  fs.rmSync(tmpAuth, { recursive: true, force: true });
});

test('WhatsAppService unwraps deviceSentMessage/ephemeral/V4 polls and immediately processes pending votes', () => {
  const db = new AppDatabase(':memory:');
  const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-poll-unwrap-'));
  const wa = new WhatsAppService({ db, authDir: tmpAuth });

  const chatJid = '120363444555666@g.us';
  const creatorJid = '6281111111111@s.whatsapp.net';
  const voterJid = '6283333333333@s.whatsapp.net';
  const pollId = 'POLL_DEVICE_SENT_01';
  const pollEncKey = crypto.randomBytes(32);

  wa.me = { id: creatorJid, lid: '', name: 'Saya', phone: '6281111111111' };
  db.upsertChat({ jid: chatJid, name: 'Grup Order Hari Ini', isGroup: true });

  // Vote arrives before poll creation
  const encryptedVote = encryptMockPollVote({
    pollEncKey,
    pollCreatorJid: creatorJid,
    pollMsgId: pollId,
    voterJid,
    selectedOptions: ['Bakso Urat x2'],
  });
  wa.ingestMessage({
    key: { id: 'VOTE_EARLY_1', remoteJid: chatJid, participant: voterJid, fromMe: false },
    pushName: 'Sari',
    messageTimestamp: 1797100100,
    message: {
      pollUpdateMessage: {
        pollCreationMessageKey: { id: pollId, remoteJid: chatJid, fromMe: true },
        vote: encryptedVote,
        senderTimestampMs: 1797100100000,
      },
    },
  });
  assert.equal(db.listPendingPollUpdates().length, 1);

  // Poll creation arrives wrapped in deviceSentMessage + ephemeralMessage + pollCreationMessageV4
  wa.ingestMessage({
    key: { id: pollId, remoteJid: chatJid, fromMe: true },
    messageTimestamp: 1797100000,
    message: {
      deviceSentMessage: {
        destinationJid: chatJid,
        message: {
          ephemeralMessage: {
            message: {
              messageContextInfo: { messageSecret: pollEncKey },
              pollCreationMessageV4: {
                message: {
                  pollCreationMessageV3: {
                    name: 'PO Hari Ini',
                    options: [{ optionName: 'Bakso Urat x2' }, { optionName: 'Mie Ayam (1)' }],
                    selectableOptionsCount: 0,
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  // Poll must be recorded and pending vote immediately decrypted without waiting for periodic sync
  const polls = db.listPolls();
  assert.equal(polls.length, 1);
  assert.equal(polls[0].poll_name, 'PO Hari Ini');
  assert.equal(db.listPendingPollUpdates().length, 0);
  const votes = db.listVotes();
  assert.equal(votes.length, 1);
  assert.equal(votes[0].qty, 2);
  assert.equal(votes[0].buyer_name, 'Sari');

  // Also verify pollCreationOptionImageMessage wrapper + encKey fallback
  wa.ingestMessage({
    key: { id: 'POLL_IMG_OPT_01', remoteJid: chatJid, fromMe: true },
    messageTimestamp: 1797100200,
    message: {
      pollCreationOptionImageMessage: {
        message: {
          pollCreationMessageV5: {
            encKey: crypto.randomBytes(32),
            name: 'PO Gambar Opsi',
            options: [{ optionName: 'Menu A' }],
            selectableOptionsCount: 1,
          },
        },
      },
    },
  });
  assert.equal(db.listPolls().length, 2);
  assert.ok(db.getPollById('POLL_IMG_OPT_01')?.message_secret_b64);

  db.close();
  fs.rmSync(tmpAuth, { recursive: true, force: true });
});

test('resolveLidMappingsFromSocket resolves LIDs in pending_poll_updates so stuck votes decrypt', async () => {
  const db = new AppDatabase(':memory:');
  const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-poll-lid-pending-'));
  const wa = new WhatsAppService({ db, authDir: tmpAuth });

  const chatJid = '120363777888999@g.us';
  const creatorJid = '6281111111111@s.whatsapp.net';
  const voterPn = '6284444444444@s.whatsapp.net';
  const voterLid = '44444444444@lid';
  const pollId = 'POLL_LID_PENDING';
  const pollEncKey = crypto.randomBytes(32);

  db.upsertChat({ jid: chatJid, name: 'Grup LID Test', isGroup: true });
  wa.ingestMessage({
    key: { id: pollId, remoteJid: chatJid, participant: creatorJid, fromMe: false },
    messageTimestamp: 1797100000,
    message: {
      messageContextInfo: { messageSecret: pollEncKey },
      pollCreationMessageV3: {
        name: 'Polling LID',
        options: [{ optionName: 'Paket 1 x3' }],
        selectableOptionsCount: 1,
      },
    },
  });

  // Vote encrypted using PN, but arrives with only LID in key (mapping not yet in SQLite contacts)
  const encryptedVote = encryptMockPollVote({
    pollEncKey,
    pollCreatorJid: creatorJid,
    pollMsgId: pollId,
    voterJid: voterPn,
    selectedOptions: ['Paket 1 x3'],
  });
  wa.ingestMessage({
    key: { id: 'VOTE_LID_1', remoteJid: chatJid, participant: voterLid, fromMe: false },
    pushName: 'Andi LID',
    messageTimestamp: 1797100050,
    message: {
      pollUpdateMessage: {
        pollCreationMessageKey: { id: pollId, remoteJid: chatJid, participant: creatorJid, fromMe: false },
        vote: encryptedVote,
        senderTimestampMs: 1797100050000,
      },
    },
  });

  assert.equal(db.listPendingPollUpdates().length, 1);
  assert.equal(db.listVotes().length, 0);

  // Connected socket provides LID -> PN mapping via signalRepository
  wa.status = 'connected';
  wa.sock = {
    groupFetchAllParticipating: async () => ({}),
    signalRepository: {
      lidMapping: {
        getPNForLID: async (lid) => (lid === voterLid ? voterPn : null),
      },
    },
  };

  const syncRes = await wa.runPeriodicSync('periodic');
  assert.equal(syncRes.ok, true);
  assert.equal(db.listPendingPollUpdates().length, 0);
  const votes = db.listVotes();
  assert.equal(votes.length, 1);
  assert.equal(votes[0].buyer_phone, '6284444444444');
  assert.equal(votes[0].qty, 3);

  db.close();
  fs.rmSync(tmpAuth, { recursive: true, force: true });
});

test('API /api/votes, /api/summary, and /api/export/excel return pollId data even when selected_group_jids filters other groups', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-poll-filter-'));
  const { app, db } = createApp({
    dbPath: path.join(tmpDir, 'test.db'),
    authDir: path.join(tmpDir, 'auth'),
    exportDir: path.join(tmpDir, 'exports'),
    autoConnectWhatsApp: false,
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    db.upsertChat({ jid: '1203630001@g.us', name: 'Grup Lama', isGroup: true });
    db.upsertChat({ jid: '1203630002@g.us', name: 'Grup Baru', isGroup: true });
    db.upsertPoll({
      pollId: 'POLL_BARU_1',
      chatJid: '1203630002@g.us',
      pollName: 'Polling Baru Hari Ini',
      options: [{ optionName: 'Ayam Bakar x2' }],
    });
    db.replaceVoterSelection({
      pollId: 'POLL_BARU_1',
      voterJid: '62855555555@s.whatsapp.net',
      buyerName: 'Dina',
      selectedOptionNames: ['Ayam Bakar x2'],
    });
    // Restrict group filter to Grup Lama only
    db.setSetting('selected_group_jids', JSON.stringify(['1203630001@g.us']));

    const votesRes = await fetch(`${baseUrl}/api/votes?pollId=POLL_BARU_1`);
    const votesJson = await votesRes.json();
    assert.equal(votesJson.total, 1);

    const summaryRes = await fetch(`${baseUrl}/api/summary?pollId=POLL_BARU_1`);
    const summaryJson = await summaryRes.json();
    assert.equal(summaryJson.summary.length, 1);

    const xlRes = await fetch(`${baseUrl}/api/export/excel?pollId=POLL_BARU_1`);
    assert.equal(xlRes.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await xlRes.arrayBuffer()));
    assert.equal(wb.getWorksheet('Hasil Polling WA').getRow(5).getCell(4).value, 'Dina');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WhatsAppService.handleConnectionOpen handles sock.user and missing sock.user without ReferenceError', async () => {
  const db = new AppDatabase(':memory:');
  const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-poll-open-'));
  const wa = new WhatsAppService({ db, authDir: tmpAuth });

  try {
    const sock = {
      user: {
        id: '6281234567890:12@s.whatsapp.net',
        lid: '99887766@lid',
        name: 'Admin Toko',
      },
    };
    wa.sock = sock;
    wa.qrDataUrl = 'data:image/png;base64,abc';
    wa.handleConnectionOpen(sock);

    assert.equal(wa.status, 'connected');
    assert.equal(wa.qrDataUrl, null);
    assert.equal(wa.me.id, '6281234567890@s.whatsapp.net');
    assert.equal(wa.me.lid, '99887766@lid');
    assert.equal(wa.me.phone, '6281234567890');
    assert.equal(wa.me.name, 'Admin Toko');

    wa.me = null;
    const emptySock = {};
    wa.sock = emptySock;
    wa.handleConnectionOpen(emptySock);

    assert.deepEqual(wa.me, {
      id: '',
      lid: '',
      name: 'Akun WhatsApp',
      phone: '-',
    });
  } finally {
    await wa.shutdown();
    db.close();
    fs.rmSync(tmpAuth, { recursive: true, force: true });
  }
});

test('Batch ingestGroups uses SQLite transaction and completes 60 groups / 6000 participants rapidly without double ingestion', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-poll-perf-'));
  const db = new AppDatabase(path.join(tmpDir, 'perf.db'));
  const wa = new WhatsAppService({ db, authDir: path.join(tmpDir, 'auth') });

  try {
    const groupsMap = {};
    for (let g = 0; g < 60; g++) {
      const gid = `1203630000${String(g).padStart(4, '0')}@g.us`;
      const participants = [];
      for (let p = 0; p < 100; p++) {
        const num = `6281${String(g).padStart(2, '0')}${String(p).padStart(6, '0')}`;
        participants.push({
          id: `${num}@s.whatsapp.net`,
          lid: `${100000 + g * 100 + p}@lid`,
        });
      }
      groupsMap[gid] = { id: gid, subject: `Grup ${g}`, participants };
    }

    wa.status = 'connected';
    wa.sock = {
      groupFetchAllParticipating: async () => groupsMap,
    };

    const t0 = Date.now();
    const res = await wa.runPeriodicSync('initial');
    const elapsedMs = Date.now() - t0;

    assert.equal(res.ok, true);
    assert.equal(res.groupsSynced, 60);
    assert.equal(db.getStats().total_groups, 60);
    assert.equal(db.getStats().anchored_groups, 0);
    assert.ok(elapsedMs < 2000, `Expected batched group sync < 2000ms, took ${elapsedMs}ms`);
  } finally {
    await wa.shutdown();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Live message recovery auto-requests history on first group anchor and missing poll vote, and nested transactions work', async () => {
  const db = new AppDatabase(':memory:');
  const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-poll-rec-'));
  const wa = new WhatsAppService({ db, authDir: tmpAuth });

  try {
    const calls = [];
    wa.status = 'connected';
    wa.sock = {
      fetchMessageHistory: async (count, key, ts) => {
        calls.push({ count, key, ts });
        return 'ok';
      },
    };

    const chat1 = '120363111000111@g.us';
    const chat2 = '120363111000222@g.us';
    db.upsertChat({ jid: chat1, name: 'Grup 1', isGroup: true });
    db.upsertChat({ jid: chat2, name: 'Grup 2', isGroup: true });

    // 1. First message in chat1 establishes anchor and triggers automatic 50-msg history scan
    wa.ingestMessage(
      {
        key: { id: 'FIRST_MSG_1', remoteJid: chat1, participant: '62811111111@s.whatsapp.net', fromMe: false },
        messageTimestamp: 1797313500,
        message: { conversation: 'halo' },
      },
      { allowHistoryRecovery: true }
    );
    assert.equal(db.getStats().anchored_groups, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].key.remoteJid, chat1);
    assert.equal(calls[0].key.id, 'FIRST_MSG_1');

    // 2. Vote for missing poll in chat2 establishes anchor and triggers missing-poll history recovery
    wa.ingestMessage(
      {
        key: { id: 'VOTE_FOR_MISSING', remoteJid: chat2, participant: '62822222222@s.whatsapp.net', fromMe: false },
        messageTimestamp: 1797313600,
        message: {
          pollUpdateMessage: {
            pollCreationMessageKey: { id: 'OLD_POLL_ID', remoteJid: chat2, fromMe: false },
            vote: { encPayload: Buffer.from([1, 2, 3]), encIv: Buffer.from([4, 5, 6]) },
            senderTimestampMs: 1797313600000,
          },
        },
      },
      { allowHistoryRecovery: true }
    );
    assert.equal(db.getStats().anchored_groups, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].key.remoteJid, chat2);
    assert.equal(db.listPendingPollUpdates().length, 1);

    // 3. Nested transaction with replaceVoterSelection inside runInTransaction
    const pollEncKey = crypto.randomBytes(32);
    const creator = '62833333333@s.whatsapp.net';
    const voter = '62844444444@s.whatsapp.net';
    db.runInTransaction(() => {
      wa.ingestMessage({
        key: { id: 'NESTED_POLL_1', remoteJid: chat1, participant: creator, fromMe: false },
        messageTimestamp: 1797313700,
        message: {
          messageContextInfo: { messageSecret: pollEncKey },
          pollCreationMessageV3: {
            name: 'PO Nested',
            options: [{ optionName: 'Menu X x2' }],
            selectableOptionsCount: 1,
          },
        },
      });
      const encryptedVote = encryptMockPollVote({
        pollEncKey,
        pollCreatorJid: creator,
        pollMsgId: 'NESTED_POLL_1',
        voterJid: voter,
        selectedOptions: ['Menu X x2'],
      });
      wa.ingestMessage({
        key: { id: 'NESTED_VOTE_1', remoteJid: chat1, participant: voter, fromMe: false },
        pushName: 'Tono',
        messageTimestamp: 1797313710,
        message: {
          pollUpdateMessage: {
            pollCreationMessageKey: { id: 'NESTED_POLL_1', remoteJid: chat1, participant: creator, fromMe: false },
            vote: encryptedVote,
            senderTimestampMs: 1797313710000,
          },
        },
      });
    });

    assert.equal(db.listVotes({ pollId: 'NESTED_POLL_1' }).length, 1);
    assert.equal(db.listVotes({ pollId: 'NESTED_POLL_1' })[0].qty, 2);
  } finally {
    await wa.shutdown();
    db.close();
    fs.rmSync(tmpAuth, { recursive: true, force: true });
  }
});

test('Manual sync awaits in-flight sync instead of skipping, and newsletter messages are ignored', async () => {
  const db = new AppDatabase(':memory:');
  const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-poll-manual-'));
  const wa = new WhatsAppService({ db, authDir: tmpAuth });

  try {
    let resolveGroups;
    wa.status = 'connected';
    wa.sock = {
      groupFetchAllParticipating: () =>
        new Promise((resolve) => {
          resolveGroups = resolve;
        }),
    };

    const periodicPromise = wa.runPeriodicSync('periodic');
    const manualPromise = wa.runPeriodicSync('manual');

    resolveGroups({
      '120363999000111@g.us': { id: '120363999000111@g.us', subject: 'Grup Cepat', participants: [] },
    });

    const [periodicRes, manualRes] = await Promise.all([periodicPromise, manualPromise]);
    assert.equal(periodicRes.ok, true);
    assert.equal(manualRes.ok, true);
    assert.equal(manualRes.groupsSynced, 1);

    // Newsletter messages must be ignored
    const changed = wa.ingestMessage({
      key: { id: 'NL_1', remoteJid: '120363424282957443@newsletter', fromMe: false },
      messageTimestamp: 1797313800,
      message: { conversation: 'channel post' },
    });
    assert.equal(changed, false);
    assert.equal(db.listChats().some((c) => c.jid.endsWith('@newsletter')), false);
  } finally {
    await wa.shutdown();
    db.close();
    fs.rmSync(tmpAuth, { recursive: true, force: true });
  }
});
