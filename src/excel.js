import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { formatVoteTime } from './parser.js';

const HEADER_FILL = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FF0F766E' }, // Deep teal/emerald
};

const SUBHEADER_FILL = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FFF0FDFA' },
};

const ZEBRA_FILL = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FFF8FAFC' },
};

const TOTAL_FILL = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FFCCFBF1' },
};

const THIN_BORDER = {
  top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
  left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
  bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
  right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
};

function formatClientLabel(row, mode) {
  const groupName = (row.client_name || '').trim();
  const pollName = (row.poll_name || '').trim();
  if (mode === 'poll_only') return pollName || groupName || '-';
  if (mode === 'group_only') return groupName || pollName || '-';
  if (groupName && pollName && groupName !== pollName) {
    return `${groupName} - ${pollName}`;
  }
  return groupName || pollName || '-';
}

/**
 * Build a styled ExcelJS workbook matching the required WhatsApp Poll output format:
 * [Client], Nama Pembeli, No HP Pembeli, Opsi yang dipilih beserta Qty, Waktu vote (Jam dan Hari)
 */
export function buildExcelWorkbook({
  db,
  pollId = '',
  chatJid = '',
  chatJids = null,
  search = '',
  includeDemo = true,
}) {
  const timeZone = db.getSetting('timezone', 'Asia/Jakarta');
  const clientMode = db.getSetting('client_label_mode', 'group_only');
  const activeChatJids = Array.isArray(chatJids)
    ? chatJids
    : chatJid || pollId
      ? []
      : db.getSelectedGroupJids();
  const votes = db.listVotes({ pollId, chatJid, chatJids: activeChatJids, search, includeDemo });
  const summary = db.getVoteSummary({ pollId, chatJid, chatJids: activeChatJids, includeDemo });

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'WA Poll Excel Exporter';
  workbook.created = new Date();

  // =========================================================================
  // SHEET 1: Hasil Polling WA (detail per pembeli & opsi)
  // =========================================================================
  const ws = workbook.addWorksheet('Hasil Polling WA', {
    views: [{ state: 'frozen', ySplit: 4 }],
  });

  // Title & Metadata Banner
  ws.mergeCells('A1:I1');
  const titleCell = ws.getCell('A1');
  titleCell.value = 'REKAP HASIL POLLING WHATSAPP';
  titleCell.font = { name: 'Calibri', size: 15, bold: true, color: { argb: 'FF0F172A' } };
  titleCell.alignment = { vertical: 'middle', horizontal: 'left' };
  ws.getRow(1).height = 28;

  ws.mergeCells('A2:I2');
  const nowFormatted = formatVoteTime(Date.now(), timeZone).waktuLengkap;
  const metaCell = ws.getCell('A2');
  metaCell.value = `Di-generate otomatis pada: ${nowFormatted} | Total Data: ${votes.length} pilihan`;
  metaCell.font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF475569' } };
  metaCell.fill = SUBHEADER_FILL;
  metaCell.alignment = { vertical: 'middle', horizontal: 'left' };
  ws.getRow(2).height = 20;

  ws.getRow(3).height = 8;

  // Table Headers (Row 4)
  const headers = [
    'No',
    'Client',
    'Nama Polling',
    'Nama Pembeli',
    'No HP Pembeli',
    'Opsi yang Dipilih beserta Qty',
    'Qty',
    'Waktu Vote (Hari & Jam)',
    'Jam',
  ];

  const headerRow = ws.getRow(4);
  headerRow.height = 26;
  headers.forEach((h, idx) => {
    const cell = headerRow.getCell(idx + 1);
    cell.value = h;
    cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = HEADER_FILL;
    cell.alignment = {
      vertical: 'middle',
      horizontal: idx === 0 || idx === 6 ? 'center' : 'left',
      wrapText: true,
    };
    cell.border = THIN_BORDER;
  });

  ws.autoFilter = {
    from: { row: 4, column: 1 },
    to: { row: 4, column: headers.length },
  };

  // Populate Rows
  let currentRowNum = 5;
  votes.forEach((v, idx) => {
    const waktu = formatVoteTime(v.voted_at, timeZone);
    const clientVal = formatClientLabel(v, clientMode);
    const opsiDenganQty = v.option_label || `${v.clean_option || v.option_name} (Qty: ${v.qty})`;

    const row = ws.getRow(currentRowNum);
    row.height = 22;

    const values = [
      idx + 1,
      clientVal,
      v.poll_name || '-',
      v.buyer_name || '-',
      String(v.buyer_phone || '-'),
      opsiDenganQty,
      Number(v.qty) || 1,
      waktu.waktuLengkap,
      waktu.jam,
    ];

    values.forEach((val, colIdx) => {
      const cell = row.getCell(colIdx + 1);
      cell.value = val;
      cell.font = { name: 'Calibri', size: 10.5, color: { argb: 'FF1E293B' } };
      cell.border = THIN_BORDER;

      if (idx % 2 === 1) {
        cell.fill = ZEBRA_FILL;
      }

      if (colIdx === 0 || colIdx === 6) {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
      } else {
        cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
      }

      // Force text format on No HP Pembeli so Excel never displays scientific notation
      if (colIdx === 4) {
        cell.numFmt = '@';
      }
      if (colIdx === 6) {
        cell.numFmt = '#,##0';
      }
    });

    currentRowNum += 1;
  });

  // Total Row
  const totalRow = ws.getRow(currentRowNum);
  totalRow.height = 24;
  for (let c = 1; c <= headers.length; c++) {
    const cell = totalRow.getCell(c);
    cell.fill = TOTAL_FILL;
    cell.border = THIN_BORDER;
    cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF0F172A' } };
  }
  totalRow.getCell(2).value = 'TOTAL';
  totalRow.getCell(6).value = `${votes.length} pilihan vote`;
  if (votes.length > 0) {
    totalRow.getCell(7).value = { formula: `SUM(G5:G${currentRowNum - 1})` };
  } else {
    totalRow.getCell(7).value = 0;
  }
  totalRow.getCell(7).alignment = { vertical: 'middle', horizontal: 'center' };
  totalRow.getCell(7).numFmt = '#,##0';

  // Column widths
  const colWidths = [6, 28, 26, 24, 19, 34, 9, 32, 16];
  colWidths.forEach((w, i) => {
    ws.getColumn(i + 1).width = w;
  });

  // =========================================================================
  // SHEET 2: Rekap per Opsi (ringkasan jumlah & qty per opsi)
  // =========================================================================
  const wsSummary = workbook.addWorksheet('Rekap per Opsi', {
    views: [{ state: 'frozen', ySplit: 4 }],
  });

  wsSummary.mergeCells('A1:F1');
  const sumTitle = wsSummary.getCell('A1');
  sumTitle.value = 'RINGKASAN TOTAL QTY PER CLIENT & OPSI';
  sumTitle.font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FF0F172A' } };
  wsSummary.getRow(1).height = 26;

  wsSummary.mergeCells('A2:F2');
  const sumMeta = wsSummary.getCell('A2');
  sumMeta.value = `Di-generate pada: ${nowFormatted}`;
  sumMeta.font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF475569' } };
  sumMeta.fill = SUBHEADER_FILL;
  wsSummary.getRow(2).height = 20;

  wsSummary.getRow(3).height = 8;

  const sumHeaders = ['No', 'Client', 'Nama Polling', 'Opsi', 'Jumlah Pembeli', 'Total Qty'];
  const sumHeaderRow = wsSummary.getRow(4);
  sumHeaderRow.height = 25;
  sumHeaders.forEach((h, idx) => {
    const cell = sumHeaderRow.getCell(idx + 1);
    cell.value = h;
    cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = HEADER_FILL;
    cell.alignment = {
      vertical: 'middle',
      horizontal: idx === 0 || idx >= 4 ? 'center' : 'left',
    };
    cell.border = THIN_BORDER;
  });

  let sRow = 5;
  summary.forEach((item, idx) => {
    const row = wsSummary.getRow(sRow);
    row.height = 22;
    const vals = [
      idx + 1,
      item.client_name || '-',
      item.poll_name || '-',
      item.clean_option || item.option_name || '-',
      Number(item.total_voters) || 0,
      Number(item.total_qty) || 0,
    ];
    vals.forEach((val, cIdx) => {
      const cell = row.getCell(cIdx + 1);
      cell.value = val;
      cell.font = { name: 'Calibri', size: 10.5, color: { argb: 'FF1E293B' } };
      cell.border = THIN_BORDER;
      if (idx % 2 === 1) cell.fill = ZEBRA_FILL;
      cell.alignment = {
        vertical: 'middle',
        horizontal: cIdx === 0 || cIdx >= 4 ? 'center' : 'left',
      };
      if (cIdx >= 4) cell.numFmt = '#,##0';
    });
    sRow += 1;
  });

  const sumTotalRow = wsSummary.getRow(sRow);
  sumTotalRow.height = 24;
  for (let c = 1; c <= sumHeaders.length; c++) {
    const cell = sumTotalRow.getCell(c);
    cell.fill = TOTAL_FILL;
    cell.border = THIN_BORDER;
    cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF0F172A' } };
  }
  sumTotalRow.getCell(2).value = 'GRAND TOTAL';
  sumTotalRow.getCell(5).value =
    summary.length > 0 ? { formula: `SUM(E5:E${sRow - 1})` } : 0;
  sumTotalRow.getCell(6).value =
    summary.length > 0 ? { formula: `SUM(F5:F${sRow - 1})` } : 0;
  sumTotalRow.getCell(5).alignment = { vertical: 'middle', horizontal: 'center' };
  sumTotalRow.getCell(6).alignment = { vertical: 'middle', horizontal: 'center' };
  sumTotalRow.getCell(5).numFmt = '#,##0';
  sumTotalRow.getCell(6).numFmt = '#,##0';

  [6, 28, 26, 30, 16, 14].forEach((w, i) => {
    wsSummary.getColumn(i + 1).width = w;
  });

  return { workbook, rowCount: votes.length };
}

export async function generateExcelBuffer(options) {
  const { workbook, rowCount } = buildExcelWorkbook(options);
  const buffer = await workbook.xlsx.writeBuffer();
  return { buffer: Buffer.from(buffer), rowCount };
}

export async function saveLatestExcelSnapshot({ db, exportDir, includeDemo = true }) {
  fs.mkdirSync(exportDir, { recursive: true });
  const fileName = 'latest-polling-wa.xlsx';
  const filePath = path.join(exportDir, fileName);
  const { workbook, rowCount } = buildExcelWorkbook({ db, includeDemo });
  await workbook.xlsx.writeFile(filePath);
  return {
    fileName,
    filePath,
    rowCount,
    generatedAt: Date.now(),
  };
}
