const state = {
  chatJid: '',
  pollId: '',
  search: '',
  activeTab: 'votes',
  polls: [],
  chats: [],
  selectedGroupJids: new Set(),
  onlyGroupsWithPolls: false,
  onlyGroups: false,
  groupSearch: '',
  waStatus: null,
  stats: null,
};

const el = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg) {
  const t = el('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), 3200);
}

function formatLocalTime(ts) {
  if (!ts) return '-';
  try {
    return new Intl.DateTimeFormat('id-ID', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
      .format(new Date(ts))
      .replace(/\./g, ':');
  } catch {
    return new Date(ts).toLocaleString();
  }
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function renderWhatsAppStatus(wa) {
  state.waStatus = wa;
  const badge = el('connBadge');
  const qrPanel = el('qrPanel');
  const connectedPanel = el('connectedPanel');
  const qrImg = el('qrImage');
  const qrPlaceholder = el('qrPlaceholder');
  const qrStatusText = el('qrStatusText');
  const waErrorMsg = el('waErrorMsg');
  const btnLogout = el('btnLogout');
  const btnReconnect = el('btnReconnect');

  if (wa.lastError) {
    waErrorMsg.textContent = wa.lastError;
    waErrorMsg.classList.remove('hidden');
  } else {
    waErrorMsg.classList.add('hidden');
  }

  const pairingBox = el('pairingCodeBox');
  if (wa.pairingCode && wa.status !== 'connected') {
    el('pairingCodeValue').textContent = wa.pairingCode;
    pairingBox.classList.remove('hidden');
  } else {
    pairingBox.classList.add('hidden');
  }

  if (wa.pollIntervalSeconds) {
    const sel = el('pollIntervalSelect');
    if (sel && Array.from(sel.options).some((o) => Number(o.value) === Number(wa.pollIntervalSeconds))) {
      sel.value = String(wa.pollIntervalSeconds);
    }
  }

  if (wa.status === 'connected') {
    badge.className = 'badge badge-success';
    badge.textContent = wa.isScanningHistory
      ? 'Terhubung (Memindai Riwayat...)'
      : wa.isSyncing
        ? 'Terhubung (Syncing...)'
        : 'Terhubung ke WhatsApp';
    qrPanel.classList.add('hidden');
    connectedPanel.classList.remove('hidden');
    btnLogout.classList.remove('hidden');
    btnReconnect.classList.add('hidden');

    el('waAccountName').textContent = wa.me?.name || 'Akun WhatsApp';
    el('waAccountPhone').textContent = wa.me?.phone ? `+${wa.me.phone}` : wa.me?.id || '-';
  } else if (wa.status === 'qr' && wa.qrDataUrl) {
    badge.className = 'badge badge-warn';
    badge.textContent = 'Menunggu Scan QR';
    qrPanel.classList.remove('hidden');
    connectedPanel.classList.add('hidden');
    btnLogout.classList.add('hidden');
    btnReconnect.classList.remove('hidden');

    qrImg.src = wa.qrDataUrl;
    qrImg.classList.remove('hidden');
    qrPlaceholder.classList.add('hidden');
  } else if (wa.status === 'connecting') {
    badge.className = 'badge badge-muted';
    badge.textContent = 'Menghubungkan...';
    qrPanel.classList.remove('hidden');
    connectedPanel.classList.add('hidden');
    btnLogout.classList.add('hidden');
    btnReconnect.classList.remove('hidden');

    qrImg.classList.add('hidden');
    qrPlaceholder.classList.remove('hidden');
    qrStatusText.textContent = 'Mempersiapkan QR Code WhatsApp...';
  } else {
    badge.className = 'badge badge-danger';
    badge.textContent = 'Terputus';
    qrPanel.classList.remove('hidden');
    connectedPanel.classList.add('hidden');
    btnLogout.classList.add('hidden');
    btnReconnect.classList.remove('hidden');

    qrImg.classList.add('hidden');
    qrPlaceholder.classList.remove('hidden');
    qrStatusText.textContent = 'Klik "Muat Ulang QR" untuk menyambungkan WhatsApp.';
  }
}

function renderStats(stats) {
  if (!stats) return;
  state.stats = stats;
  el('kpiPolls').textContent = stats.total_polls ?? 0;
  el('kpiBuyers').textContent = stats.total_buyers ?? 0;
  el('kpiVotes').textContent = stats.total_votes ?? 0;
  el('kpiQty').textContent = stats.total_qty ?? 0;

  if (stats.lastSync?.finished_at) {
    el('lastSyncBadge').textContent = `Sync terakhir: ${formatLocalTime(stats.lastSync.finished_at)}`;
  } else {
    el('lastSyncBadge').textContent = 'Sync terakhir: -';
  }
}

function renderExportMeta(meta) {
  if (!meta || meta.cleared) {
    el('autoExportInfo').textContent = 'Belum ada file export otomatis.';
    return;
  }
  if (meta.error) return;
  el('autoExportInfo').textContent =
    `${meta.fileName} (${meta.rowCount} baris) — ${formatLocalTime(meta.generatedAt)}`;
}

async function loadPollsDropdown() {
  const { polls, chats, selectedGroupJids } = await api('/api/polls?ignoreGroupFilter=true');
  state.polls = polls || [];
  state.chats = chats || [];
  state.selectedGroupJids = new Set(selectedGroupJids || []);

  const pollsTabCount = el('pollsTabCount');
  if (pollsTabCount) pollsTabCount.textContent = state.polls.length;

  renderPollsListTable();
  renderGroupPicker();

  // Populate Group/Chat Filter Dropdown — groups/chats with polls first, then all synced groups
  const groupSelect = el('groupFilter');
  const prevChat = state.chatJid;
  const chatInfoMap = new Map();

  for (const c of state.chats) {
    chatInfoMap.set(c.jid, {
      jid: c.jid,
      name: c.name || c.jid,
      isGroup: c.is_group === 1,
      pollCount: 0,
      totalQty: 0,
    });
  }

  for (const p of state.polls) {
    const cur = chatInfoMap.get(p.chat_jid) || {
      jid: p.chat_jid,
      name: p.client_name || p.chat_jid,
      isGroup: p.chat_jid.endsWith('@g.us'),
      pollCount: 0,
      totalQty: 0,
    };
    if (p.client_name && p.client_name !== p.chat_jid) cur.name = p.client_name;
    cur.pollCount += 1;
    cur.totalQty += Number(p.total_qty) || 0;
    chatInfoMap.set(p.chat_jid, cur);
  }

  const allDropdownItems = Array.from(chatInfoMap.values()).sort((a, b) => {
    if (b.pollCount !== a.pollCount) return b.pollCount - a.pollCount;
    if (b.totalQty !== a.totalQty) return b.totalQty - a.totalQty;
    if (a.isGroup !== b.isGroup) return a.isGroup ? -1 : 1;
    return a.name.localeCompare(b.name, 'id');
  });

  const groupCount = allDropdownItems.filter((c) => c.isGroup).length;
  const chatCount = allDropdownItems.length - groupCount;
  const groupsWithPolls = allDropdownItems.filter((c) => c.pollCount > 0);
  renderPollGroupsBanner(groupsWithPolls, groupCount);

  groupSelect.innerHTML = `<option value="">Semua Grup & Chat (${groupsWithPolls.length} ber-polling • ${groupCount} grup)</option>`;
  for (const g of allDropdownItems) {
    const opt = document.createElement('option');
    opt.value = g.jid;
    const dot = g.pollCount > 0 ? '🟢 ' : '⚪ ';
    const prefix = g.isGroup ? '[Grup] ' : '[Chat] ';
    const suffix = g.pollCount > 0
      ? ` — ADA POLLING (${g.pollCount} polling • ${g.totalQty} vote)`
      : '';
    opt.textContent = `${dot}${prefix}${g.name}${suffix}`;
    groupSelect.appendChild(opt);
  }

  if (prevChat && chatInfoMap.has(prevChat)) {
    groupSelect.value = prevChat;
  } else {
    state.chatJid = '';
  }

  renderPollOptionsDropdown();
}

function renderPollGroupsBanner(groupsWithPolls, totalGroups) {
  const banner = el('pollGroupsBanner');
  const badge = el('pollGroupsCountBadge');
  const chips = el('pollGroupsChips');
  if (!banner || !badge || !chips) return;

  const hasAny = groupsWithPolls.length > 0;
  banner.classList.toggle('has-active-polls', hasAny);
  badge.textContent = hasAny
    ? `${groupsWithPolls.length} dari ${totalGroups || groupsWithPolls.length} grup`
    : `0 dari ${totalGroups} grup`;
  badge.className = hasAny ? 'pill pill-poll-active' : 'pill pill-muted';

  if (!hasAny) {
    const anchored = state.stats?.anchored_groups ?? 0;
    const isConnected = state.waStatus?.status === 'connected';
    if (isConnected && totalGroups > 0 && anchored === 0) {
      chips.innerHTML = `<span class="muted-text">Terdeteksi ${totalGroups} grup WA, namun belum ada riwayat pesan grup yang masuk (0 grup ber-jangkar). Kirim/tunggu 1 pesan di grup WA agar polling otomatis dipindai, atau klik <strong>Logout / Ganti Akun</strong> lalu scan QR ulang untuk menarik riwayat semua grup.</span>`;
    } else if (isConnected && anchored > 0) {
      chips.innerHTML = `<span class="muted-text">Belum ada grup yang terdeteksi memiliki polling saat ini (${anchored} dari ${totalGroups} grup siap dipindai). Klik <strong>Scan Riwayat Polling Grup</strong> untuk mencari polling lama di grup WA, atau buat/vote polling baru di WA.</span>`;
    } else {
      chips.innerHTML =
        '<span class="muted-text">Belum ada grup yang terdeteksi memiliki polling saat ini. Klik <strong>Scan Riwayat Polling Grup</strong> untuk mencari polling lama di grup WA, atau buat/vote polling baru di WA.</span>';
    }
    return;
  }

  chips.innerHTML = groupsWithPolls
    .map((g) => {
      const isActive = state.chatJid === g.jid;
      const typeLabel = g.isGroup ? '' : '[Chat] ';
      return `
        <button type="button" class="poll-group-chip ${isActive ? 'active' : ''}" data-chat-jid="${escapeHtml(g.jid)}">
          <span class="chip-dot"></span>
          <span>${escapeHtml(typeLabel + g.name)}</span>
          <span>(${g.pollCount} polling • ${g.totalQty} vote)</span>
        </button>
      `;
    })
    .join('');

  chips.querySelectorAll('.poll-group-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetJid = btn.dataset.chatJid || '';
      state.chatJid = state.chatJid === targetJid ? '' : targetJid;
      state.pollId = '';
      el('groupFilter').value = state.chatJid;
      renderPollOptionsDropdown();
      renderPollGroupsBanner(groupsWithPolls, totalGroups);
      document.querySelector('.tab[data-tab="votes"]')?.click();
      loadVotes();
      loadSummary();
    });
  });
}

function renderPollsListTable() {
  const tbody = el('pollsListTbody');
  if (!tbody) return;

  if (!state.polls || state.polls.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="7" class="empty-cell">Belum ada polling tersimpan di sistem.</td></tr>';
    return;
  }

  tbody.innerHTML = state.polls
    .map((p, idx) => {
      const demoBadge = p.is_demo ? '<span class="pill pill-demo">Contoh</span>' : '';
      return `
        <tr>
          <td class="col-center">${idx + 1}</td>
          <td><strong>${escapeHtml(p.client_name)}</strong>${demoBadge}</td>
          <td>${escapeHtml(p.poll_name)}</td>
          <td class="col-center">${p.voter_count ?? 0}</td>
          <td class="col-center"><strong>${p.total_qty ?? 0}</strong></td>
          <td>${escapeHtml(formatLocalTime(p.updated_at))}</td>
          <td class="col-center">
            <div class="action-btns">
              <button class="btn btn-sm btn-secondary btn-view-poll" data-poll-id="${escapeHtml(p.poll_id)}" data-chat-jid="${escapeHtml(p.chat_jid)}" type="button">Lihat Vote</button>
              <button class="btn btn-sm btn-primary btn-dl-poll" data-poll-id="${escapeHtml(p.poll_id)}" type="button">Excel</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('.btn-view-poll').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.chatJid = btn.dataset.chatJid || '';
      state.pollId = btn.dataset.pollId || '';
      el('groupFilter').value = state.chatJid;
      renderPollOptionsDropdown();
      el('pollFilter').value = state.pollId;
      el('btnRenameClient').classList.toggle('hidden', !state.pollId);
      // Switch to votes tab
      document.querySelector('.tab[data-tab="votes"]')?.click();
      loadVotes();
      loadSummary();
    });
  });

  tbody.querySelectorAll('.btn-dl-poll').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = btn.dataset.pollId;
      window.location.href = `/api/export/excel?pollId=${encodeURIComponent(pid)}`;
    });
  });
}

function renderPollOptionsDropdown() {
  const select = el('pollFilter');
  const prev = state.pollId;
  const visiblePolls = state.chatJid
    ? state.polls.filter((p) => p.chat_jid === state.chatJid)
    : state.polls;

  select.innerHTML = '<option value="">Semua Polling</option>';
  for (const p of visiblePolls) {
    const opt = document.createElement('option');
    opt.value = p.poll_id;
    const demoTag = p.is_demo ? ' [Contoh]' : '';
    opt.textContent = `${p.client_name} — ${p.poll_name} (${p.total_qty} Qty)${demoTag}`;
    select.appendChild(opt);
  }

  if (prev && visiblePolls.some((p) => p.poll_id === prev)) {
    select.value = prev;
  } else {
    state.pollId = '';
  }

  el('btnRenameClient').classList.toggle('hidden', !state.pollId);
}

function renderGroupPicker() {
  const container = el('groupListContainer');
  if (!container) return;

  const pollStatsByChat = new Map();
  for (const p of state.polls) {
    const cur = pollStatsByChat.get(p.chat_jid) || { pollCount: 0, totalQty: 0, name: p.client_name };
    cur.pollCount += 1;
    cur.totalQty += Number(p.total_qty) || 0;
    pollStatsByChat.set(p.chat_jid, cur);
  }

  // Merge all synced groups & chats + any chat that has a poll
  const mergedChats = new Map();
  for (const c of state.chats) mergedChats.set(c.jid, c);
  for (const [jid, st] of pollStatsByChat.entries()) {
    if (!mergedChats.has(jid)) {
      mergedChats.set(jid, { jid, name: st.name || jid, is_group: jid.endsWith('@g.us') ? 1 : 0 });
    }
  }

  const totalCount = mergedChats.size;
  const countEl = el('selectedGroupsCount');
  if (countEl) {
    countEl.textContent = state.selectedGroupJids.size > 0
      ? `${state.selectedGroupJids.size}/${totalCount} dipilih`
      : String(totalCount);
  }

  const q = state.groupSearch.toLowerCase();
  const filtered = Array.from(mergedChats.values())
    .filter((g) => {
      if (state.onlyGroupsWithPolls && !pollStatsByChat.has(g.jid)) return false;
      if (state.onlyGroups && g.is_group !== 1) return false;
      return !q || (g.name || '').toLowerCase().includes(q) || g.jid.toLowerCase().includes(q);
    })
    .sort((a, b) => {
      const pa = pollStatsByChat.get(a.jid)?.pollCount || 0;
      const pb = pollStatsByChat.get(b.jid)?.pollCount || 0;
      if (pb !== pa) return pb - pa;
      if ((b.is_group || 0) !== (a.is_group || 0)) return (b.is_group || 0) - (a.is_group || 0);
      return (a.name || a.jid).localeCompare(b.name || b.jid, 'id');
    });

  if (filtered.length === 0) {
    container.innerHTML = totalCount === 0
      ? '<div class="empty-cell">Belum ada grup atau chat tersinkron. Hubungkan WhatsApp untuk mulai sinkronisasi.</div>'
      : '<div class="empty-cell">Tidak ada grup/chat yang cocok dengan filter pencarian.</div>';
    return;
  }

  container.innerHTML = filtered
    .map((g) => {
      const checked = state.selectedGroupJids.has(g.jid);
      const pStat = pollStatsByChat.get(g.jid);
      const hasPoll = Boolean(pStat);
      const typePill = g.is_group === 1
        ? '<span class="pill">Grup</span>'
        : '<span class="pill pill-demo" style="margin-left:0;">Chat</span>';
      const pollBadge = hasPoll
        ? `<span class="pill pill-poll-active">● ADA POLLING (${pStat.pollCount} polling • ${pStat.totalQty} vote)</span>`
        : '<span class="pill pill-muted">Belum ada polling</span>';
      const viewBtn = hasPoll
        ? `<button type="button" class="btn btn-xs btn-primary btn-jump-group-polls" data-chat-jid="${escapeHtml(g.jid)}">Lihat Polling</button>`
        : '';
      const scanBtn = g.has_history_anchor
        ? `<button type="button" class="btn btn-xs btn-secondary btn-scan-one-group" data-chat-jid="${escapeHtml(g.jid)}">Scan Riwayat</button>`
        : '';
      return `
        <label class="group-item ${hasPoll ? 'has-poll' : ''} ${checked ? 'selected' : ''}">
          <input type="checkbox" class="group-checkbox" value="${escapeHtml(g.jid)}" ${checked ? 'checked' : ''} />
          <div class="group-item-body">
            <div class="group-item-name">${escapeHtml(g.name || g.jid)}</div>
            <div class="group-item-jid">${escapeHtml(g.jid)}</div>
            <div class="group-item-badges">${pollBadge}${typePill}${viewBtn}${scanBtn}</div>
          </div>
        </label>
      `;
    })
    .join('');

  container.querySelectorAll('.btn-jump-group-polls').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      state.chatJid = btn.dataset.chatJid || '';
      state.pollId = '';
      el('groupFilter').value = state.chatJid;
      renderPollOptionsDropdown();
      document.querySelector('.tab[data-tab="votes"]')?.click();
      loadVotes();
      loadSummary();
    });
  });

  container.querySelectorAll('.btn-scan-one-group').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const chatJid = btn.dataset.chatJid;
      btn.disabled = true;
      btn.textContent = 'Memindai...';
      try {
        const res = await api('/api/wa/scan-history', {
          method: 'POST',
          body: JSON.stringify({ chatJid, count: 50 }),
        });
        showToast(res.result?.message || 'Permintaan riwayat dikirim');
      } catch (err) {
        showToast(`Gagal memindai riwayat: ${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Scan Riwayat';
      }
    });
  });

  container.querySelectorAll('.group-checkbox').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const jid = e.target.value;
      if (e.target.checked) {
        state.selectedGroupJids.add(jid);
      } else {
        state.selectedGroupJids.delete(jid);
      }
      e.target.closest('.group-item')?.classList.toggle('selected', e.target.checked);
      if (countEl) {
        countEl.textContent = state.selectedGroupJids.size > 0
          ? `${state.selectedGroupJids.size}/${totalCount} dipilih`
          : String(totalCount);
      }
    });
  });
}

async function loadVotes() {
  const params = new URLSearchParams();
  if (state.chatJid) params.set('chatJid', state.chatJid);
  if (state.pollId) params.set('pollId', state.pollId);
  if (state.search) params.set('search', state.search);

  const { votes } = await api(`/api/votes?${params.toString()}`);
  const tbody = el('votesTbody');

  if (!votes || votes.length === 0) {
    const matchingPolls = state.polls.filter(
      (p) => (!state.chatJid || p.chat_jid === state.chatJid) && (!state.pollId || p.poll_id === state.pollId)
    );
    const hiddenByGroupFilter =
      !state.chatJid &&
      !state.pollId &&
      state.selectedGroupJids.size > 0 &&
      matchingPolls.some((p) => p.is_demo !== 1 && !state.selectedGroupJids.has(p.chat_jid));

    if (hiddenByGroupFilter) {
      tbody.innerHTML =
        '<tr><td colspan="8" class="empty-cell">Ada polling di grup lain yang sedang tersembunyi oleh filter "Grup &amp; Chat". <button type="button" id="btnResetGroupFilterInline" class="btn btn-sm btn-secondary" style="margin-left:8px;">Tampilkan Semua Grup</button></td></tr>';
      el('btnResetGroupFilterInline')?.addEventListener('click', () => el('btnClearGroupSelection')?.click());
    } else if (matchingPolls.length > 0 && !state.search) {
      const titles = matchingPolls
        .slice(0, 3)
        .map((p) => `"${escapeHtml(p.poll_name)}"`)
        .join(', ');
      const extra = matchingPolls.length > 3 ? ` (+${matchingPolls.length - 3} lainnya)` : '';
      tbody.innerHTML = `<tr><td colspan="8" class="empty-cell">Polling sudah terdeteksi (${matchingPolls.length} polling: ${titles}${extra}), tetapi belum ada suara/vote yang masuk. <button type="button" id="btnGotoPollsTab" class="btn btn-sm btn-secondary" style="margin-left:8px;">Lihat Daftar Polling</button></td></tr>`;
      el('btnGotoPollsTab')?.addEventListener('click', () => document.querySelector('.tab[data-tab="polls"]')?.click());
    } else if (state.search) {
      tbody.innerHTML =
        '<tr><td colspan="8" class="empty-cell">Tidak ada data vote yang cocok dengan kata kunci pencarian.</td></tr>';
    } else {
      tbody.innerHTML =
        '<tr><td colspan="8" class="empty-cell">Belum ada data polling. Scan QR WhatsApp, buat polling di WA, atau klik "Scan Riwayat Polling Grup".</td></tr>';
    }
    return;
  }

  tbody.innerHTML = votes
    .map((v, idx) => {
      const demoBadge = v.is_demo ? '<span class="pill pill-demo">Contoh</span>' : '';
      return `
        <tr>
          <td class="col-center">${idx + 1}</td>
          <td>
            <strong>${escapeHtml(v.client_name)}</strong>${demoBadge}
            <span class="sub-line">${escapeHtml(v.poll_name)}</span>
          </td>
          <td>${escapeHtml(v.buyer_name)}</td>
          <td class="phone-mono">${escapeHtml(v.buyer_phone)}</td>
          <td><span class="pill">${escapeHtml(v.option_label || v.option_name)}</span></td>
          <td class="col-center"><strong>${Number(v.qty) || 1}</strong></td>
          <td>
            <div>${escapeHtml(v.hari)}</div>
            <span class="sub-line">${escapeHtml(v.jam)}</span>
          </td>
          <td class="col-center">
            <button class="btn btn-sm btn-ghost btn-del-vote" data-id="${v.id}" title="Hapus baris">Hapus</button>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('.btn-del-vote').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      if (!confirm('Hapus data vote ini?')) return;
      try {
        await api(`/api/votes/${id}`, { method: 'DELETE' });
        showToast('Baris vote dihapus');
        await refreshAllData();
      } catch (err) {
        showToast(`Gagal menghapus: ${err.message}`);
      }
    });
  });
}

async function loadSummary() {
  const params = new URLSearchParams();
  if (state.chatJid) params.set('chatJid', state.chatJid);
  if (state.pollId) params.set('pollId', state.pollId);

  const { summary } = await api(`/api/summary?${params.toString()}`);
  const tbody = el('summaryTbody');

  if (!summary || summary.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">Belum ada rekap opsi.</td></tr>';
    return;
  }

  tbody.innerHTML = summary
    .map(
      (s, idx) => `
      <tr>
        <td class="col-center">${idx + 1}</td>
        <td><strong>${escapeHtml(s.client_name)}</strong></td>
        <td>${escapeHtml(s.poll_name)}</td>
        <td>${escapeHtml(s.clean_option || s.option_name)}</td>
        <td class="col-center">${s.total_voters}</td>
        <td class="col-center"><strong>${s.total_qty}</strong></td>
      </tr>
    `
    )
    .join('');
}

async function loadLogs() {
  const { syncRuns, messages } = await api('/api/logs');

  const syncTbody = el('syncLogsTbody');
  if (!syncRuns || syncRuns.length === 0) {
    syncTbody.innerHTML = '<tr><td colspan="5" class="empty-cell">Belum ada log sync.</td></tr>';
  } else {
    syncTbody.innerHTML = syncRuns
      .map(
        (r) => `
        <tr>
          <td>${escapeHtml(formatLocalTime(r.finished_at))}</td>
          <td>${escapeHtml(r.trigger_type)}</td>
          <td>${r.groups_synced}</td>
          <td>${r.votes_processed}</td>
          <td>${escapeHtml(r.notes || r.status)}</td>
        </tr>
      `
      )
      .join('');
  }

  const msgTbody = el('msgLogsTbody');
  if (!messages || messages.length === 0) {
    msgTbody.innerHTML = '<tr><td colspan="3" class="empty-cell">Belum ada pesan polling tercatat.</td></tr>';
  } else {
    msgTbody.innerHTML = messages
      .map(
        (m) => `
        <tr>
          <td>${escapeHtml(formatLocalTime(m.timestamp_ms))}</td>
          <td><span class="pill">${escapeHtml(m.msg_type)}</span></td>
          <td>${escapeHtml(m.summary)}</td>
        </tr>
      `
      )
      .join('');
  }
}

async function refreshAllData() {
  const statusData = await api('/api/status');
  renderWhatsAppStatus(statusData.whatsapp);
  renderStats(statusData.stats);
  renderExportMeta(statusData.latestExport);

  if (statusData.settings?.client_label_mode) {
    el('clientModeSelect').value = statusData.settings.client_label_mode;
  }

  await loadPollsDropdown();
  await Promise.all([loadVotes(), loadSummary(), loadLogs()]);
}

function connectSSE() {
  const es = new EventSource('/api/events');

  es.addEventListener('status', (evt) => {
    try {
      renderWhatsAppStatus(JSON.parse(evt.data));
    } catch {
      // ignore
    }
  });

  es.addEventListener('init', (evt) => {
    try {
      const payload = JSON.parse(evt.data);
      renderStats(payload.stats);
      renderExportMeta(payload.latestExport);
      refreshAllData().catch(() => {});
    } catch {
      // ignore
    }
  });

  es.addEventListener('data', (evt) => {
    try {
      const payload = JSON.parse(evt.data);
      if (payload?.reason === 'logout-reset') {
        state.chatJid = '';
        state.pollId = '';
        state.search = '';
        state.polls = [];
        state.chats = [];
        state.selectedGroupJids = new Set();
        const searchEl = el('searchInput');
        if (searchEl) searchEl.value = '';
      }
    } catch {
      // ignore
    }
    refreshAllData().catch(() => {});
  });

  es.addEventListener('sync', (evt) => {
    try {
      const payload = JSON.parse(evt.data);
      const prevAnchored = state.stats?.anchored_groups ?? 0;
      renderStats(payload.stats);
      const anchoredChanged = (payload.stats?.anchored_groups ?? 0) !== prevAnchored;
      if (
        (payload.stats?.total_chats ?? 0) !== state.chats.length ||
        (payload.stats?.total_polls ?? 0) !== state.polls.length ||
        anchoredChanged
      ) {
        loadPollsDropdown().catch(() => {});
      }
      if (state.activeTab === 'logs') loadLogs().catch(() => {});
    } catch {
      // ignore
    }
  });

  es.addEventListener('export', (evt) => {
    try {
      renderExportMeta(JSON.parse(evt.data));
    } catch {
      // ignore
    }
  });
}

// --- Event Listeners ---
function bindEvents() {
  // Tabs
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
      btn.classList.add('active');
      state.activeTab = btn.dataset.tab;
      el(`tab-${state.activeTab}`).classList.remove('hidden');
      if (state.activeTab === 'logs') loadLogs().catch(() => {});
    });
  });

  // Filters
  el('groupFilter').addEventListener('change', (e) => {
    state.chatJid = e.target.value;
    state.pollId = '';
    document.querySelectorAll('.poll-group-chip').forEach((chip) => {
      chip.classList.toggle('active', chip.dataset.chatJid === state.chatJid);
    });
    renderPollOptionsDropdown();
    loadVotes();
    loadSummary();
  });

  el('pollFilter').addEventListener('change', (e) => {
    state.pollId = e.target.value;
    el('btnRenameClient').classList.toggle('hidden', !state.pollId);
    loadVotes();
    loadSummary();
  });

  let searchTimer;
  el('searchInput').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = e.target.value.trim();
      loadVotes();
    }, 220);
  });

  el('btnRenameClient').addEventListener('click', async () => {
    if (!state.pollId) return;
    const poll = state.polls.find((p) => p.poll_id === state.pollId);
    const nextName = prompt('Masukkan nama [Client] baru untuk polling ini:', poll?.client_name || '');
    if (!nextName || !nextName.trim()) return;
    try {
      await api(`/api/polls/${encodeURIComponent(state.pollId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ clientName: nextName.trim() }),
      });
      showToast('Nama [Client] diperbarui');
      await refreshAllData();
    } catch (err) {
      showToast(`Gagal mengubah nama: ${err.message}`);
    }
  });

  // WhatsApp controls
  el('btnReconnect').addEventListener('click', async () => {
    try {
      await api('/api/wa/connect', { method: 'POST' });
      showToast('Meminta QR Code baru...');
    } catch (err) {
      showToast(`Gagal: ${err.message}`);
    }
  });

  el('btnRequestPairing').addEventListener('click', async () => {
    const phoneNumber = el('pairingPhoneInput').value.trim();
    if (!phoneNumber) {
      showToast('Masukkan nomor WhatsApp Anda terlebih dahulu (misal 0812...)');
      return;
    }
    const btn = el('btnRequestPairing');
    btn.disabled = true;
    try {
      const res = await api('/api/wa/pairing-code', {
        method: 'POST',
        body: JSON.stringify({ phoneNumber }),
      });
      if (res.pairingCode) {
        el('pairingCodeValue').textContent = res.pairingCode;
        el('pairingCodeBox').classList.remove('hidden');
        showToast(`Kode pairing dibuat: ${res.pairingCode}`);
      }
    } catch (err) {
      showToast(`Gagal membuat kode pairing: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  el('btnLogout').addEventListener('click', async () => {
    if (!confirm('Putuskan sesi WhatsApp saat ini, reset seluruh data akun, dan buat QR Code baru?')) return;
    try {
      await api('/api/wa/logout', { method: 'POST' });
      state.chatJid = '';
      state.pollId = '';
      state.search = '';
      state.selectedGroupJids = new Set();
      const searchEl = el('searchInput');
      if (searchEl) searchEl.value = '';
      showToast('Sesi diputuskan & data direset. Menyiapkan QR baru...');
      await refreshAllData();
    } catch (err) {
      showToast(`Gagal logout: ${err.message}`);
    }
  });

  el('btnSyncNow').addEventListener('click', async () => {
    const btn = el('btnSyncNow');
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Syncing...';
    try {
      const res = await api('/api/wa/sync', { method: 'POST' });
      if (res.result?.error) {
        showToast(`Sync error: ${res.result.error}`);
      } else if (res.stats?.total_polls === 0 && res.stats?.total_groups > 0 && res.stats?.anchored_groups === 0) {
        showToast(`Sync selesai (${res.result?.groupsSynced ?? 0} grup). Belum ada riwayat pesan grup — kirim 1 pesan di grup atau Logout & scan QR ulang.`);
      } else {
        showToast(`Sync selesai (${res.result?.groupsSynced ?? 0} grup, ${res.result?.votesProcessed ?? 0} vote diproses)`);
      }
      await refreshAllData();
    } catch (err) {
      showToast(`Sync gagal: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  });

  el('btnScanHistory')?.addEventListener('click', async () => {
    const btn = el('btnScanHistory');
    btn.disabled = true;
    const prevText = btn.textContent;
    btn.textContent = 'Memindai Riwayat...';
    try {
      const res = await api('/api/wa/scan-history', {
        method: 'POST',
        body: JSON.stringify({ count: 50 }),
      });
      showToast(res.result?.message || 'Pemindaian riwayat dimulai');
      await refreshAllData();
    } catch (err) {
      showToast(`Gagal memindai riwayat: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  });

  // Settings
  el('btnSaveInterval').addEventListener('click', async () => {
    const seconds = Number(el('pollIntervalSelect').value);
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ poll_interval_seconds: seconds }),
      });
      showToast(`Interval polling diubah menjadi ${seconds} detik`);
    } catch (err) {
      showToast(`Gagal menyimpan interval: ${err.message}`);
    }
  });

  el('clientModeSelect').addEventListener('change', async (e) => {
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ client_label_mode: e.target.value }),
      });
      showToast('Format kolom [Client] diperbarui');
    } catch (err) {
      showToast(`Gagal menyimpan: ${err.message}`);
    }
  });

  // Excel Download & Regenerate
  el('btnDownloadExcel').addEventListener('click', () => {
    const params = new URLSearchParams();
    if (state.chatJid) params.set('chatJid', state.chatJid);
    if (state.pollId) params.set('pollId', state.pollId);
    if (state.search) params.set('search', state.search);
    window.location.href = `/api/export/excel?${params.toString()}`;
  });

  el('btnRegenerateExcel').addEventListener('click', async () => {
    try {
      const res = await api('/api/export/regenerate', { method: 'POST' });
      renderExportMeta(res.latestExport);
      showToast('File Excel otomatis berhasil diperbarui');
    } catch (err) {
      showToast(`Gagal generate Excel: ${err.message}`);
    }
  });

  // Demo data buttons
  el('btnSeedDemo').addEventListener('click', async () => {
    try {
      await api('/api/demo/seed', { method: 'POST' });
      showToast('Data contoh berhasil dimuat & Excel otomatis dibuat');
      await refreshAllData();
    } catch (err) {
      showToast(`Gagal memuat contoh: ${err.message}`);
    }
  });

  el('btnClearDemo').addEventListener('click', async () => {
    try {
      await api('/api/demo/clear', { method: 'DELETE' });
      showToast('Data contoh dihapus');
      await refreshAllData();
    } catch (err) {
      showToast(`Gagal menghapus contoh: ${err.message}`);
    }
  });

  // Group picker controls
  el('onlyGroupsWithPollsCheck').addEventListener('change', (e) => {
    state.onlyGroupsWithPolls = e.target.checked;
    renderGroupPicker();
  });

  el('onlyGroupsCheck')?.addEventListener('change', (e) => {
    state.onlyGroups = e.target.checked;
    renderGroupPicker();
  });

  el('groupSearchInput').addEventListener('input', (e) => {
    state.groupSearch = e.target.value.trim();
    renderGroupPicker();
  });

  el('btnSaveGroupSelection').addEventListener('click', async () => {
    try {
      const selected = Array.from(state.selectedGroupJids);
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ selected_group_jids: selected }),
      });
      showToast(
        selected.length > 0
          ? `Filter grup disimpan (${selected.length} grup terpilih)`
          : 'Menampilkan semua grup'
      );
      await refreshAllData();
    } catch (err) {
      showToast(`Gagal menyimpan pilihan grup: ${err.message}`);
    }
  });

  el('btnClearGroupSelection').addEventListener('click', async () => {
    state.selectedGroupJids.clear();
    renderGroupPicker();
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ selected_group_jids: [] }),
      });
      showToast('Filter direset: menampilkan semua grup');
      await refreshAllData();
    } catch (err) {
      showToast(`Gagal reset grup: ${err.message}`);
    }
  });
}

bindEvents();
connectSSE();
refreshAllData().catch((err) => showToast(`Gagal memuat data: ${err.message}`));
