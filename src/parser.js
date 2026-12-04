/**
 * Parsing and formatting helpers for WhatsApp Poll votes, quantities,
 * phone numbers, and Indonesian date/time labels.
 */

const UNIT_PATTERN =
  '(?:pcs|pc|porsi|box|dus|pack|pak|bungkus|bks|cup|gelas|buah|bh|set|unit|pasang|botol|btl)';

/**
 * Extract numeric Qty and clean option label from a WhatsApp poll option string.
 * Examples:
 *  - "Nasi Goreng x2" -> { rawOption, cleanOption: "Nasi Goreng", qty: 2 }
 *  - "3x Ayam Bakar" -> { rawOption, cleanOption: "Ayam Bakar", qty: 3 }
 *  - "Paket Hemat (2)" -> { rawOption, cleanOption: "Paket Hemat", qty: 2 }
 *  - "Es Teh - 4 cup" -> { rawOption, cleanOption: "Es Teh", qty: 4 }
 *  - "Sate Ayam qty: 5" -> { rawOption, cleanOption: "Sate Ayam", qty: 5 }
 *  - "Bakso Spesial" -> { rawOption, cleanOption: "Bakso Spesial", qty: 1 }
 */
export function parseOptionQty(optionText) {
  const rawOption = String(optionText || '').trim();
  if (!rawOption) {
    return { rawOption: '', cleanOption: '', qty: 1, formatted: '(Qty: 1)' };
  }

  let qty = 1;
  let cleanOption = rawOption;

  // 1. Explicit "qty 2", "qty: 2", "qty=2"
  const qtyKeywordMatch = rawOption.match(/\bqty\s*[:=]?\s*(\d{1,4})\b/i);
  if (qtyKeywordMatch) {
    const parsed = parseInt(qtyKeywordMatch[1], 10);
    if (parsed > 0) {
      qty = parsed;
      cleanOption = rawOption
        .replace(/\(\s*qty\s*[:=]?\s*\d{1,4}\s*\)/i, '')
        .replace(/[-–—,]?\s*\bqty\s*[:=]?\s*\d{1,4}\b/i, '')
        .trim();
    }
  } else {
    // 2. Multiplier after/with text: "x2", "x 2", "×3", "(x2)"
    const xAfterMatch = rawOption.match(/(?:^|[\s(\[-])[x×]\s*(\d{1,4})(?=$|[\s)\],.])/i);
    // 3. Multiplier before text: "2x", "2 x", "(2x)"
    const xBeforeMatch = rawOption.match(/(?:^|[\s(\[-])(\d{1,4})\s*[x×](?=$|[\s)\],.])/i);

    if (xAfterMatch) {
      const parsed = parseInt(xAfterMatch[1], 10);
      if (parsed > 0) {
        qty = parsed;
        cleanOption = rawOption
          .replace(/\(\s*[x×]\s*\d{1,4}\s*\)/i, '')
          .replace(/(?:^|[\s-])[-–—]?\s*[x×]\s*\d{1,4}(?=$|[\s,.])/i, ' ')
          .trim();
      }
    } else if (xBeforeMatch) {
      const parsed = parseInt(xBeforeMatch[1], 10);
      if (parsed > 0) {
        qty = parsed;
        cleanOption = rawOption
          .replace(/\(\s*\d{1,4}\s*[x×]\s*\)/i, '')
          .replace(/(?:^|[\s-])[-–—]?\s*\d{1,4}\s*[x×](?=$|[\s,.])/i, ' ')
          .trim();
      }
    } else {
      // 4. Countable packaging unit: "2 pcs", "3 box", "4 porsi"
      const unitRegex = new RegExp(
        `(?:^|[\\s(\\-–—])(\\d{1,4})\\s*${UNIT_PATTERN}\\b`,
        'i'
      );
      const unitMatch = rawOption.match(unitRegex);
      if (unitMatch) {
        const parsed = parseInt(unitMatch[1], 10);
        if (parsed > 0) {
          qty = parsed;
          const stripParenUnit = new RegExp(
            `\\(\\s*\\d{1,4}\\s*${UNIT_PATTERN}\\s*\\)`,
            'i'
          );
          const stripInlineUnit = new RegExp(
            `[-–—,]?\\s*\\b\\d{1,4}\\s*${UNIT_PATTERN}\\b`,
            'i'
          );
          cleanOption = rawOption
            .replace(stripParenUnit, '')
            .replace(stripInlineUnit, '')
            .trim();
        }
      } else {
        // 5. Trailing parenthesized small integer: "Paket A (2)" (avoid years like 2025/2026)
        const parenNumMatch = rawOption.match(/\((\d{1,3})\)\s*$/);
        if (parenNumMatch) {
          const parsed = parseInt(parenNumMatch[1], 10);
          if (parsed > 0 && parsed < 500) {
            qty = parsed;
            cleanOption = rawOption.replace(/\(\d{1,3}\)\s*$/, '').trim();
          }
        }
      }
    }
  }

  // Cleanup dangling separators
  cleanOption = cleanOption.replace(/^[-–—:,\s]+|[-–—:,\s]+$/g, '').replace(/\s{2,}/g, ' ');
  if (!cleanOption) {
    cleanOption = rawOption;
  }

  return {
    rawOption,
    cleanOption,
    qty,
    formatted: `${cleanOption} (Qty: ${qty})`,
  };
}

/**
 * Normalize a WhatsApp JID by stripping the device suffix (:xx).
 * e.g. "628123456789:14@s.whatsapp.net" -> "628123456789@s.whatsapp.net"
 */
export function normalizeJid(jid) {
  if (!jid || typeof jid !== 'string') return '';
  const [userPart, serverPart] = jid.split('@');
  if (!serverPart) return jid.trim();
  const baseUser = userPart.split(':')[0];
  return `${baseUser}@${serverPart}`;
}

/**
 * Extract readable phone number from a JID or explicit phone string.
 */
export function extractPhoneNumber(jid, fallbackPhone = '') {
  if (fallbackPhone) {
    const cleaned = String(fallbackPhone).replace(/[^\d]/g, '');
    if (cleaned.length >= 8) return cleaned;
  }

  const normalized = normalizeJid(jid);
  if (!normalized) return '-';

  const [user, server] = normalized.split('@');
  if (server === 's.whatsapp.net' || server === 'c.us') {
    const digits = user.replace(/[^\d]/g, '');
    return digits || normalized;
  }

  if (server === 'lid') {
    return `LID:${user}`;
  }

  return user || '-';
}

/**
 * Format a millisecond epoch timestamp into Indonesian day & time strings.
 */
export function formatVoteTime(timestampMs, timeZone = 'Asia/Jakarta') {
  const ts = Number(timestampMs) || Date.now();
  const date = new Date(ts);

  let dayPart;
  let timePart;
  let tzLabel;

  try {
    dayPart = new Intl.DateTimeFormat('id-ID', {
      timeZone,
      weekday: 'long',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(date);

    timePart = new Intl.DateTimeFormat('id-ID', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
      .format(date)
      .replace(/\./g, ':');

    const tzParts = new Intl.DateTimeFormat('id-ID', {
      timeZone,
      timeZoneName: 'short',
    }).formatToParts(date);
    tzLabel = tzParts.find((p) => p.type === 'timeZoneName')?.value || 'WIB';
  } catch {
    dayPart = date.toISOString().slice(0, 10);
    timePart = date.toISOString().slice(11, 19);
    tzLabel = 'UTC';
  }

  return {
    timestampMs: ts,
    iso: date.toISOString(),
    hari: dayPart,
    jam: `${timePart} ${tzLabel}`,
    waktuLengkap: `${dayPart}, ${timePart} ${tzLabel}`,
  };
}
