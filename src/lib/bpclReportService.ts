import { supabase } from './supabase';
import { staffDb } from './staffDb';
import { isCurrentStaffOrManager } from './staffAuth';

export interface BpclBillItem {
  consumer_number: string;
  consumer_name: string;
  order_no?: string;
  book_date?: string;
  cash_memo?: string;
  refill_type?: string;
  status: string;
  type: 'PENDING' | 'ONLINE';
}

export interface BpclReportData {
  agent_name: string;
  agent_id?: string;
  report_date: string;
  checked_done: boolean;
  checked_at?: string;
  checked_by?: string;
  archived?: boolean;
  no_supply?: boolean;
  pending_bills: BpclBillItem[];
  online_bills: BpclBillItem[];
  raw_text?: string;
  updated_at?: string;
}

const BPCL_STORAGE_PREFIX = 'bgcls_bpcl_report_';

/**
 * BPCL reports are stored inside settlement `notes`, which also contain the
 * full scanned-bill JSON and the pasted BPCL raw text. Re-downloading all of
 * them on every roster refresh is expensive, so keep a short per-date cache.
 */
const BPCL_CLOUD_CACHE_TTL_MS = 15 * 60 * 1000;
const bpclCloudCache = new Map<
  string,
  { at: number; data: Record<string, BpclReportData> }
>();
const BPCL_TAG = '__BGCLS_BPCL_REPORT__';
const SCANNED_TAG = '__BGCLS_SCANNED_BILLS__';

/**
 * One long-lived channel for BPCL/archive/no-supply broadcasts.
 *
 * Realtime `send()` is only delivered on a channel that has finished joining.
 * Creating a channel and immediately calling send() (the previous behaviour)
 * dropped every broadcast, so other staff devices only saw archive / no-supply
 * changes after a manual reload. The day-end scanner already uses this pattern.
 */
let bpclBroadcastChannel: ReturnType<typeof supabase.channel> | null = null;
let bpclBroadcastJoined = false;

function getBpclBroadcastChannel() {
  if (!bpclBroadcastChannel) {
    bpclBroadcastChannel = supabase.channel('bgcls_bpcl_channel', {
      config: { broadcast: { self: false } },
    });
    bpclBroadcastChannel.subscribe((status: string) => {
      bpclBroadcastJoined = status === 'SUBSCRIBED';
    });
  }
  return bpclBroadcastChannel;
}

async function broadcastBpclUpdate(payload: Record<string, unknown>): Promise<void> {
  try {
    const channel = getBpclBroadcastChannel();
    if (!bpclBroadcastJoined) {
      for (let i = 0; i < 10 && !bpclBroadcastJoined; i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    await channel.send({ type: 'broadcast', event: 'bpcl_report_updated', payload });
  } catch (err) {
    // Realtime is an optimisation; the database write has already succeeded.
    console.warn('BPCL realtime broadcast skipped:', err);
  }
}

const getStorageKey = (dateStr: string, agentName: string): string => {
  const norm = (agentName || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
  return `${BPCL_STORAGE_PREFIX}${dateStr}_${norm}`;
};

/**
 * Extract BPCL Report JSON from settlement notes column
 */
export function extractBpclReportFromNotes(notes: string | null | undefined): BpclReportData | null {
  if (!notes || !notes.includes(BPCL_TAG)) return null;
  try {
    let raw = notes.split(BPCL_TAG)[1];
    if (!raw) return null;
    if (raw.includes(SCANNED_TAG)) {
      raw = raw.split(SCANNED_TAG)[0];
    }
    const jsonStr = raw.trim();
    const parsed: BpclReportData = JSON.parse(jsonStr);
    if (parsed) {
      parsed.raw_text = sanitizeRawTextWithActiveBills(
        parsed.raw_text,
        parsed.pending_bills,
        parsed.online_bills
      );
    }
    return parsed;
  } catch (e) {
    console.warn('Failed to parse BPCL report from notes:', e);
    return null;
  }
}

/**
 * Merge BPCL Report into settlement notes column without clobbering scanned bills
 */
export function mergeBpclIntoNotes(currentNotes: string | null | undefined, bpclData: BpclReportData): string {
  const note = currentNotes || '';
  let scannedPart = '';
  if (note.includes(SCANNED_TAG)) {
    const afterScanned = note.split(SCANNED_TAG)[1];
    scannedPart = afterScanned.split(BPCL_TAG)[0].trim();
  }
  let baseText = note.split(SCANNED_TAG)[0].split(BPCL_TAG)[0].trim();

  let result = baseText ? `${baseText}\n` : '';
  if (scannedPart) {
    result += `${SCANNED_TAG}${scannedPart}\n`;
  }
  result += `${BPCL_TAG}${JSON.stringify(bpclData)}`;
  return result.trim();
}

type BpclSection = 'PENDING' | 'ONLINE';

const stripBpclMarkup = (value: string): string => value.replace(/[*_`]/g, '').trim();

// Field labels can legitimately contain words like "Pending" or "PayNBook" in their
// values (e.g. "Status: Online Paid - Pending", "Refill Type: PayNBook Apps").
// Never treat those lines as section headers.
const BPCL_FIELD_LINE_RE =
  /^(?:consumer|cons|customer|name|order|book(?:ing)?|cash|memo|invoice|refill|type|status(?!\s+report\b)|date|address|mobile|phone|amount|delivery\s*boy)\b/i;

const BPCL_BILL_START_RE =
  /^\s*\*{0,2}\s*(?:Consumer\s*(?:No\.?|Number|#)|Cons\s*(?:No\.?|Number|#))\s*\*{0,2}\s*[:.-]?/i;

/**
 * Classifies a header line. Only the header line itself may change the section,
 * so a bill's Status/Refill Type values can never flip the section mid-report.
 */
function classifyBpclSectionLine(line: string): BpclSection | null {
  const clean = stripBpclMarkup(line).replace(/\s+/g, ' ').trim();
  if (!clean || BPCL_FIELD_LINE_RE.test(clean)) return null;

  if (/\bdelivery\s+pending\b/i.test(clean)) {
    return 'PENDING';
  }
  if (/\bonline\s+(?:bills?|paid|pending)\b|\bpay\s*n?\s*book\b|^online\b/i.test(clean)) {
    return 'ONLINE';
  }
  if (/\bpending\s+(?:bills?|deliver(?:y|ies))\b|^pending\b/i.test(clean)) {
    return 'PENDING';
  }
  return null;
}

function parseBpclBillChunk(chunk: string, section: BpclSection): BpclBillItem | null {
  const consMatch = chunk.match(
    /^\s*\*{0,2}\s*(?:Consumer\s*(?:No\.?|Number|#)|Cons\s*(?:No\.?|Number|#))\s*\*{0,2}\s*[:.-]?\s*\*{0,2}\s*([0-9a-zA-Z]+)/im
  );
  if (!consMatch) return null;

  const pick = (re: RegExp): string => {
    const match = chunk.match(re);
    return match ? stripBpclMarkup(match[1]) : '';
  };

  const nameMatch = pick(
    /^\s*\*{0,2}\s*(?:Customer\s*Name|Consumer\s*Name|Cons\s*Name|Name)\s*\*{0,2}\s*[:.-]?\s*\*{0,2}\s*([^\n\r]+)/im
  );
  const orderMatch = pick(
    /^\s*\*{0,2}\s*(?:Order\s*(?:No\.?|Number|#)?)\s*\*{0,2}\s*[:.-]?\s*\*{0,2}\s*([0-9a-zA-Z]+)/im
  );
  const bookDateMatch = pick(
    /^\s*\*{0,2}\s*(?:Book(?:ing)?\s*Date|Date)\s*\*{0,2}\s*[:.-]?\s*\*{0,2}\s*([0-9][0-9/.-]*)/im
  );
  const cashMemoMatch = pick(
    /^\s*\*{0,2}\s*(?:Cash\s*Memo|Memo(?:\s*(?:No\.?|Number|#))?|Invoice(?:\s*(?:No\.?|Number|#))?)\s*\*{0,2}\s*[:.-]?\s*\*{0,2}\s*([0-9a-zA-Z]+)/im
  );
  const refillTypeMatch = pick(
    /^\s*\*{0,2}\s*(?:Refill\s*Type|Type)\s*\*{0,2}\s*[:.-]?\s*\*{0,2}\s*([^\n\r]+)/im
  );
  const statusMatch = pick(
    /^\s*\*{0,2}\s*Status\s*\*{0,2}\s*[:.-]?\s*\*{0,2}\s*([^\n\r]+)/im
  );

  return {
    consumer_number: consMatch[1].trim(),
    consumer_name: nameMatch,
    order_no: orderMatch,
    book_date: bookDateMatch,
    cash_memo: cashMemoMatch,
    refill_type: refillTypeMatch,
    status: statusMatch || (section === 'PENDING' ? 'Delivery Pending' : 'Online Bill (Delivery Done)'),
    type: section,
  };
}

const isOnlinePaidBpclBill = (bill: BpclBillItem): boolean =>
  /online|pay\s*n?\s*book/i.test(`${bill.status || ''} ${bill.refill_type || ''}`);

const isPendingDeliveryBpclBill = (bill: BpclBillItem): boolean =>
  /\bpending\b/i.test(bill.status || '');

const hasConsumerNumber = (list: BpclBillItem[], consumerNumber: string): boolean =>
  list.some((b) => b.consumer_number.trim().toLowerCase() === consumerNumber.trim().toLowerCase());

/**
 * Robust parser for BPCL Status Report text from WhatsApp / AI agents.
 *
 * Sections are detected from header lines only, so words inside bill fields
 * (e.g. "PayNBook Apps", "Online Paid - Pending", "Delivery Pending") can never
 * move a bill into the wrong list.
 *
 * A bill that is paid online but still awaiting delivery ("Online Paid - Pending")
 * is counted in BOTH the pending list and the online list.
 */
export function parseBpclReportText(rawText: string): {
  pendingBills: BpclBillItem[];
  onlineBills: BpclBillItem[];
} {
  const pendingBills: BpclBillItem[] = [];
  const onlineBills: BpclBillItem[] = [];

  if (!rawText || !rawText.trim()) {
    return { pendingBills, onlineBills };
  }

  let currentSection: BpclSection = 'PENDING';
  const chunks: Array<{ text: string; section: BpclSection }> = [];
  let currentLines: string[] = [];
  let currentChunkSection: BpclSection = 'PENDING';

  const flushChunk = () => {
    if (currentLines.length > 0) {
      chunks.push({ text: currentLines.join('\n'), section: currentChunkSection });
      currentLines = [];
    }
  };

  const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
  for (const line of lines) {
    const section = classifyBpclSectionLine(line);
    if (section) {
      flushChunk();
      currentSection = section;
      continue;
    }

    if (BPCL_BILL_START_RE.test(line)) {
      flushChunk();
      currentChunkSection = currentSection;
      currentLines = [line];
    } else if (currentLines.length > 0) {
      currentLines.push(line);
    }
  }
  flushChunk();

  for (const chunk of chunks) {
    const item = parseBpclBillChunk(chunk.text, chunk.section);
    if (!item) continue;

    if (item.type === 'PENDING') {
      if (!hasConsumerNumber(pendingBills, item.consumer_number)) {
        pendingBills.push(item);
      }
      // A pending bill already paid online (PayNBook) also belongs to the online list.
      if (
        isOnlinePaidBpclBill(item) &&
        !hasConsumerNumber(onlineBills, item.consumer_number)
      ) {
        onlineBills.push({ ...item, type: 'ONLINE' });
      }
    } else {
      if (!hasConsumerNumber(onlineBills, item.consumer_number)) {
        onlineBills.push(item);
      }
      // Online-paid but not yet delivered still needs a delivery boy: count it as pending too.
      if (
        isPendingDeliveryBpclBill(item) &&
        !hasConsumerNumber(pendingBills, item.consumer_number)
      ) {
        pendingBills.push({ ...item, type: 'PENDING' });
      }
    }
  }

  return { pendingBills, onlineBills };
}

/**
 * Removes a specific bill's text block from the raw BPCL report text.
 * Keeps the remaining text, section headers, and formatting completely clean.
 */
export function removeBillFromRawText(
  rawText: string | undefined | null,
  consumerNumber: string,
  billType?: 'PENDING' | 'ONLINE'
): string {
  if (!rawText || !rawText.trim()) return '';
  const num = consumerNumber.trim();
  const escapedNum = num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const billPattern =
    '(?:\\r?\\n)*[\\t ]*\\*?(?:Consumer No|Cons No|Consumer Number):\\*?[\\t ]*' +
    escapedNum +
    '(?:\\b|\\*)(?:[\\s\\S]*?)(?=(?:\\r?\\n+[\\t ]*\\*?(?:Consumer No|Cons No|Consumer Number):|\\r?\\n+[\\t ]*\\*?(?:BPCL Status Report|Status Report|Delivery Pending|Online Bills|PayNBook|Online Paid)|$))';

  if (!billType) {
    return rawText
      .replace(new RegExp(billPattern, 'i'), '')
      .replace(/(\r?\n){3,}/g, '\n\n')
      .trim();
  }

  // Section-aware removal
  const sectionSplitter = /(?=(?:^|\r?\n)\s*\*?(?:BPCL Status Report|Status Report|Delivery Pending|Online Bills|PayNBook|Online Paid)[^\r\n]*)/i;
  const sections = rawText.split(sectionSplitter);

  const updatedSections = sections.map((sec) => {
    const firstLine = sec.trim().split(/\r?\n/)[0] || '';
    let secType: 'PENDING' | 'ONLINE' = 'PENDING';
    if (/Delivery Pending/i.test(firstLine)) {
      secType = 'PENDING';
    } else if (/Online Bills|PayNBook|Online Paid/i.test(firstLine)) {
      secType = 'ONLINE';
    }

    if (secType !== billType) {
      return sec;
    }

    return sec.replace(new RegExp(billPattern, 'i'), '');
  });

  return updatedSections
    .join('')
    .replace(/(\r?\n){3,}/g, '\n\n')
    .trim();
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Updates the Status line of every bill block that belongs to the given consumer.
 * Used when a bill is delivered/removed from the pending list but still exists in
 * the online section, so it is not re-added to pending by the parser.
 */
export function markBillStatusInRawText(
  rawText: string | undefined | null,
  consumerNumber: string,
  newStatus: string
): string {
  if (!rawText || !rawText.trim()) return rawText || '';

  const escapedNum = escapeRegExp(consumerNumber.trim());
  const blockPattern = new RegExp(
    '(\\*?(?:Consumer No|Cons No|Consumer Number)\\s*:?\\s*\\*?\\s*' +
      escapedNum +
      '\\b[\\s\\S]*?)(?=(?:\\r?\\n+[\\t ]*\\*?(?:Consumer No|Cons No|Consumer Number)\\s*:|\\r?\\n+[\\t ]*\\*?(?:BPCL Status Report|Status Report|Delivery Pending|Online Bills|PayNBook|Online Paid)[^\\r\\n]*)|$)',
    'gi'
  );

  return rawText.replace(blockPattern, (block) => {
    if (/^\s*\*?Status\s*:?/im.test(block)) {
      return block.replace(/^(\s*\*?Status\s*:?\s*\*?\s*).*$/im, `$1${newStatus}`);
    }
    return `${block.replace(/\s+$/, '')}\nStatus: ${newStatus}`;
  });
}

function rawTextContainsConsumer(rawText: string, consumerNumber: string): boolean {
  const escapedNum = escapeRegExp(consumerNumber.trim());
  return new RegExp(
    '(?:Consumer No|Cons No|Consumer Number)\\s*:?\\s*\\*?\\s*' + escapedNum + '\\b',
    'i'
  ).test(rawText);
}

/**
 * Formats a single BpclBillItem as standard BPCL text chunk.
 */
export function formatBpclBillBlock(bill: BpclBillItem): string {
  const lines: string[] = [
    `*Consumer No:* ${bill.consumer_number}`,
    `*Customer Name:* ${bill.consumer_name || 'Consumer'}`,
  ];
  if (bill.order_no) lines.push(`Order No: ${bill.order_no}`);
  if (bill.refill_type) lines.push(`Refill Type: ${bill.refill_type}`);
  if (bill.book_date) lines.push(`Book Date: ${bill.book_date}`);
  if (bill.cash_memo) lines.push(`Cash Memo: ${bill.cash_memo}`);
  if (bill.status) lines.push(`Status: ${bill.status}`);
  return lines.join('\n');
}

/**
 * Builds standard formatted BPCL text from structured pending and online bills.
 */
export function buildRawTextFromBills(
  pendingBills?: BpclBillItem[],
  onlineBills?: BpclBillItem[]
): string {
  const parts: string[] = [];
  if (pendingBills && pendingBills.length > 0) {
    parts.push('*BPCL Status Report: Delivery Pending*');
    pendingBills.forEach((b) => {
      parts.push(formatBpclBillBlock({ ...b, type: 'PENDING' }));
    });
  }
  if (onlineBills && onlineBills.length > 0) {
    parts.push('*BPCL Status Report: Online Bills (PayNBook)*');
    onlineBills.forEach((b) => {
      parts.push(formatBpclBillBlock({ ...b, type: 'ONLINE' }));
    });
  }
  return parts.join('\n\n').trim();
}

/**
 * Appends a bill block to the raw BPCL text under the appropriate section.
 */
export function appendBillToRawText(
  rawText: string | undefined | null,
  bill: BpclBillItem
): string {
  const current = (rawText || '').trim();
  const billBlock = formatBpclBillBlock(bill);

  if (!current) {
    const header =
      bill.type === 'PENDING'
        ? '*BPCL Status Report: Delivery Pending*'
        : '*BPCL Status Report: Online Bills (PayNBook)*';
    return `${header}\n\n${billBlock}`;
  }

  const targetRegex =
    bill.type === 'PENDING' ? /Delivery Pending/i : /Online Bills|PayNBook|Online Paid/i;

  if (targetRegex.test(current)) {
    const sectionSplitter = /(?=(?:^|\r?\n)\s*\*?(?:BPCL Status Report|Status Report|Delivery Pending|Online Bills|PayNBook|Online Paid)[^\r\n]*)/i;
    const sections = current.split(sectionSplitter);
    let inserted = false;
    const updatedSections = sections.map((sec) => {
      if (inserted) return sec;
      const firstLine = sec.trim().split(/\r?\n/)[0] || '';
      let secType: 'PENDING' | 'ONLINE' = 'PENDING';
      if (/Delivery Pending/i.test(firstLine)) {
        secType = 'PENDING';
      } else if (/Online Bills|PayNBook|Online Paid/i.test(firstLine)) {
        secType = 'ONLINE';
      }
      if (secType === bill.type) {
        inserted = true;
        return `${sec.trim()}\n\n${billBlock}\n`;
      }
      return sec;
    });
    return updatedSections
      .join('\n\n')
      .replace(/(\r?\n){3,}/g, '\n\n')
      .trim();
  } else {
    const header =
      bill.type === 'PENDING'
        ? '*BPCL Status Report: Delivery Pending*'
        : '*BPCL Status Report: Online Bills (PayNBook)*';
    return `${current}\n\n${header}\n\n${billBlock}`;
  }
}

/**
 * Synchronizes rawText with active pending and online bills,
 * purging any deleted/stale bills that might linger in the raw report text,
 * and ensuring newly added/cleared bills are present.
 */
export function sanitizeRawTextWithActiveBills(
  rawText: string | undefined | null,
  pendingBills?: BpclBillItem[],
  onlineBills?: BpclBillItem[]
): string {
  const hasPending = Array.isArray(pendingBills) && pendingBills.length > 0;
  const hasOnline = Array.isArray(onlineBills) && onlineBills.length > 0;

  if (!rawText || !rawText.trim()) {
    if (hasPending || hasOnline) {
      return buildRawTextFromBills(pendingBills, onlineBills);
    }
    return '';
  }

  if (!pendingBills && !onlineBills) return rawText;

  const activePendingSet = new Set(
    (pendingBills || []).map((b) => b.consumer_number.trim().toLowerCase())
  );
  const activeOnlineSet = new Set(
    (onlineBills || []).map((b) => b.consumer_number.trim().toLowerCase())
  );

  const billPattern =
    '(?:\\r?\\n)*[\\t ]*\\*?(?:Consumer No|Cons No|Consumer Number):\\*?[\\t ]*' +
    '([0-9a-zA-Z]+)' +
    '(?:\\b|\\*)(?:[\\s\\S]*?)(?=(?:\\r?\\n+[\\t ]*\\*?(?:Consumer No|Cons No|Consumer Number):|\\r?\\n+[\\t ]*\\*?(?:BPCL Status Report|Status Report|Delivery Pending|Online Bills|PayNBook|Online Paid)|$))';

  const sectionSplitter = /(?=(?:^|\r?\n)\s*\*?(?:BPCL Status Report|Status Report|Delivery Pending|Online Bills|PayNBook|Online Paid)[^\r\n]*)/i;
  const sections = rawText.split(sectionSplitter);

  const cleanedSections = sections.map((sec) => {
    const firstLine = sec.trim().split(/\r?\n/)[0] || '';
    let secType: 'PENDING' | 'ONLINE' = 'PENDING';
    if (/Delivery Pending/i.test(firstLine)) {
      secType = 'PENDING';
    } else if (/Online Bills|PayNBook|Online Paid/i.test(firstLine)) {
      secType = 'ONLINE';
    }

    const activeSet = secType === 'PENDING' ? activePendingSet : activeOnlineSet;

    return sec.replace(new RegExp(billPattern, 'gi'), (match, consNo) => {
      const cleanNo = (consNo || '').trim().toLowerCase();
      if (!activeSet.has(cleanNo)) {
        return '';
      }
      return match;
    });
  });

  let result = cleanedSections
    .join('')
    .replace(/(\r?\n){3,}/g, '\n\n')
    .trim();

  // Ensure any active bills that were not in rawText are preserved
  if (pendingBills) {
    pendingBills.forEach((bill) => {
      const cleanNo = bill.consumer_number.trim().toLowerCase();
      const pattern = new RegExp(`(?:Consumer No|Cons No|Consumer Number):\\*?[\\t ]*${cleanNo}\\b`, 'i');
      if (!pattern.test(result)) {
        result = appendBillToRawText(result, { ...bill, type: 'PENDING' });
      }
    });
  }
  if (onlineBills) {
    onlineBills.forEach((bill) => {
      const cleanNo = bill.consumer_number.trim().toLowerCase();
      const pattern = new RegExp(`(?:Consumer No|Cons No|Consumer Number):\\*?[\\t ]*${cleanNo}\\b`, 'i');
      if (!pattern.test(result)) {
        result = appendBillToRawText(result, { ...bill, type: 'ONLINE' });
      }
    });
  }

  return result.replace(/(\r?\n){3,}/g, '\n\n').trim();
}

/**
 * Retrieve local cached BPCL report for a delivery boy
 */
export function getLocalBpclReport(dateStr: string, agentName: string): BpclReportData | null {
  try {
    const raw = localStorage.getItem(getStorageKey(dateStr, agentName));
    if (!raw) return null;
    const data: BpclReportData = JSON.parse(raw);
    if (data) {
      data.raw_text = sanitizeRawTextWithActiveBills(
        data.raw_text,
        data.pending_bills,
        data.online_bills
      );
    }
    return data;
  } catch {
    return null;
  }
}

/**
 * Save BPCL report to local cache
 */
export function setLocalBpclReport(dateStr: string, agentName: string, data: BpclReportData): void {
  try {
    localStorage.setItem(getStorageKey(dateStr, agentName), JSON.stringify(data));
  } catch (err) {
    console.warn('Failed to save BPCL report to localStorage:', err);
  }
}

interface SettlementStatusRow {
  id: string;
  agent_id?: string | null;
  agent_name?: string | null;
  notes?: string | null;
  updated_at?: string | null;
  cylinder_price?: number | null;
  online_cylinders?: number | null;
  returned_full_cylinders?: number | null;
  actual_cash?: number | null;
}

/**
 * Finds the settlement row for a (date, delivery boy) pair.
 *
 * Matching is done in JS after one query for the date because:
 *  - PostgREST `or=(agent_id.eq...,agent_name.ilike...)` breaks when a name
 *    contains a comma or other filter characters,
 *  - agent_id can be NULL on rows created by other screens,
 *  - duplicate rows can exist (the DB unique key includes agent_id, and NULLs
 *    are distinct), so maybeSingle() would otherwise pick an arbitrary one.
 * The most recently updated matching row wins.
 */
export async function findSettlementRowForAgent(
  dateStr: string,
  agentName: string,
  agentId?: string
): Promise<SettlementStatusRow | null> {
  try {
    // Read only the small status columns first. `notes` is ~13.6 KB/row, so
    // downloading it for every delivery boy just to find one row was one of
    // the largest egress sources in the app.
    const { data, error } = await staffDb
      .from('staff_cylinder_settlements')
      .select('id, agent_id, agent_name, updated_at, cylinder_price, online_cylinders, returned_full_cylinders, actual_cash')
      .eq('settlement_date', dateStr);

    if (error) {
      console.warn('Settlement lookup failed:', error.message);
      return null;
    }

    const rows = (Array.isArray(data) ? data : []) as SettlementStatusRow[];
    const normName = (agentName || '').trim().toUpperCase();

    const matches = rows.filter((row) => {
      if (agentId && row.agent_id === agentId) return true;
      return (row.agent_name || '').trim().toUpperCase() === normName;
    });

    if (matches.length === 0) return null;

    matches.sort((a, b) => {
      const aTime = Date.parse(a.updated_at || '') || 0;
      const bTime = Date.parse(b.updated_at || '') || 0;
      return bTime - aTime;
    });

    const match = matches[0];

    // Fetch the notes blob for the single matched row only. Retry once: a
    // transient failure here must not make the caller think the row has no
    // notes (a save merges against them and could overwrite existing bills).
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { data: notesRow, error: notesError } = await staffDb
          .from('staff_cylinder_settlements')
          .select('notes')
          .eq('id', match.id)
          .maybeSingle();
        if (!notesError) {
          return { ...match, notes: (notesRow as any)?.notes ?? null };
        }
      } catch (_) {
        // retry once
      }
    }

    // Fallback: a direct read (RLS still applies) if the Edge Function failed.
    try {
      const { data: directRow, error: directError } = await supabase
        .from('staff_cylinder_settlements')
        .select('notes')
        .eq('id', match.id)
        .maybeSingle();
      if (!directError) {
        return { ...match, notes: (directRow as any)?.notes ?? null };
      }
    } catch (_) {}

    // Do not return a match without its notes: callers merge against them.
    return null;
  } catch (err) {
    console.warn('Settlement lookup error:', err);
    return null;
  }
}

/**
 * Fetch BPCL report for a single delivery boy on a specific date (Cloud + Local)
 */
export async function fetchBpclReport(
  dateStr: string,
  agentName: string,
  agentId?: string
): Promise<BpclReportData | null> {
  const normName = agentName.trim().toUpperCase();

  // 1. Try cloud from staff_cylinder_settlements
  try {
    const row = await findSettlementRowForAgent(dateStr, agentName, agentId);
    if (row?.notes) {
      const parsed = extractBpclReportFromNotes(row.notes);
      if (parsed) {
        setLocalBpclReport(dateStr, normName, parsed);
        return parsed;
      }
    }
  } catch (err) {
    console.warn('Failed to fetch BPCL report from cloud:', err);
  }

  // 2. Fallback to localStorage
  return getLocalBpclReport(dateStr, normName);
}

/**
 * Fetch all BPCL reports for all delivery boys for a specific date (for Roster badges)
 */
export async function fetchAllBpclReportsForDate(
  dateStr: string,
  options: { force?: boolean } = {}
): Promise<Record<string, BpclReportData>> {
  const result: Record<string, BpclReportData> = {};

  // 1. Fetch from cloud (short cache; force when a BPCL edit must be visible)
  const fetchedStampKey = `bgcls_bpcl_cloud_fetched_${dateStr}`;
  let localFetchFresh = false;
  try {
    const stamp = Number(localStorage.getItem(fetchedStampKey) || 0);
    localFetchFresh = stamp > 0 && Date.now() - stamp < BPCL_CLOUD_CACHE_TTL_MS;
  } catch (_) {}

  const cachedCloud = bpclCloudCache.get(dateStr);
  if (
    !options.force &&
    ((cachedCloud && Date.now() - cachedCloud.at < BPCL_CLOUD_CACHE_TTL_MS) ||
      localFetchFresh)
  ) {
    if (cachedCloud) Object.assign(result, cachedCloud.data);
  } else {
    try {
      // Preferred: the BPCL-only view returns just the BPCL JSON, not the
      // ~13.6 KB `notes` blob that also carries every scanned bill.
      let data: any = null;
      let error: any = null;

      ({ data, error } = await staffDb
        .from('staff_cylinder_settlements_bpcl')
        .select('agent_id, agent_name, updated_at, bpcl_report')
        .eq('settlement_date', dateStr));

      // Direct staff read if the Edge Function has not been redeployed with the
      // new view in its allowlist yet.
      if (error?.code === 'TABLE_NOT_ALLOWED' && isCurrentStaffOrManager()) {
        ({ data, error } = await supabase
          .from('staff_cylinder_settlements_bpcl')
          .select('agent_id, agent_name, updated_at, bpcl_report')
          .eq('settlement_date', dateStr));
      }

      if (error) throw error;

      if (Array.isArray(data)) {
        data.forEach((row) => {
          const normName = (row.agent_name || '').trim().toUpperCase();
          const raw = row.bpcl_report as BpclReportData | null;
          if (!raw || typeof raw !== 'object') return;

          const parsed: BpclReportData = {
            ...raw,
            agent_name: raw.agent_name || row.agent_name,
            report_date: raw.report_date || dateStr,
            pending_bills: Array.isArray(raw.pending_bills) ? raw.pending_bills : [],
            online_bills: Array.isArray(raw.online_bills) ? raw.online_bills : [],
          };
          parsed.raw_text = sanitizeRawTextWithActiveBills(
            parsed.raw_text,
            parsed.pending_bills,
            parsed.online_bills
          );

          const existing = result[normName];
          const parsedTime = new Date(parsed.updated_at || row.updated_at || 0).getTime();
          const existingTime = new Date(existing?.updated_at || 0).getTime();
          if (!existing || parsedTime >= existingTime) {
            result[normName] = parsed;
            setLocalBpclReport(dateStr, normName, parsed);
          }
        });

        bpclCloudCache.set(dateStr, { at: Date.now(), data: { ...result } });
        try {
          localStorage.setItem(fetchedStampKey, String(Date.now()));
        } catch (_) {}
      }
    } catch (err) {
      // Legacy fallback: parse the BPCL JSON out of the full notes blob
      // (used until the lightweight view is deployed).
      try {
        const { data, error } = await staffDb
          .from('staff_cylinder_settlements')
          .select('agent_name, agent_id, notes, updated_at')
          .eq('settlement_date', dateStr);

        if (!error && Array.isArray(data)) {
          data.forEach((row) => {
            const normName = (row.agent_name || '').trim().toUpperCase();
            if (!row.notes) return;
            const parsed = extractBpclReportFromNotes(row.notes);
            if (!parsed) return;
            const existing = result[normName];
            const parsedTime = new Date(parsed.updated_at || row.updated_at || 0).getTime();
            const existingTime = new Date(existing?.updated_at || 0).getTime();
            if (!existing || parsedTime >= existingTime) {
              result[normName] = parsed;
              setLocalBpclReport(dateStr, normName, parsed);
            }
          });

          bpclCloudCache.set(dateStr, { at: Date.now(), data: { ...result } });
          try {
            localStorage.setItem(fetchedStampKey, String(Date.now()));
          } catch (_) {}
        }
      } catch (fallbackErr) {
        console.warn('Failed to fetch all BPCL reports for date:', fallbackErr);
      }
    }
  }

  // 2. Merge local storage keys
  try {
    const prefix = `${BPCL_STORAGE_PREFIX}${dateStr}_`;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix)) {
        const raw = localStorage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw);
          const norm = (parsed.agent_name || '').trim().toUpperCase();
          if (norm) {
            const existing = result[norm];
            if (!existing) {
              result[norm] = parsed;
            } else {
              const localTime = new Date(parsed.updated_at || 0).getTime();
              const existingTime = new Date(existing.updated_at || 0).getTime();
              if (localTime > existingTime) {
                result[norm] = parsed;
              }
            }
          }
        }
      }
    }
  } catch (_) {}

  // Every entry in this map was fetched for `dateStr`. Stamp the date so
  // callers can safely ignore maps that belong to a different day (the
  // archive/no-supply reconciliation depends on this to not copy one day's
  // flags onto another day).
  Object.values(result).forEach((rep) => {
    if (rep) rep.report_date = dateStr;
  });

  return result;
}

/**
 * Broadcast + local event once a BPCL/archive/no-supply write is committed.
 */
async function finishBpclSave(
  dateStr: string,
  agentName: string,
  reportData: BpclReportData
): Promise<void> {
  await broadcastBpclUpdate({ dateStr, agentName, reportData });

  try {
    window.dispatchEvent(
      new CustomEvent('bgcls-bpcl-updated', {
        detail: { dateStr, agentName, reportData },
      })
    );
  } catch (_) {}
}

/**
 * Save BPCL Report to Cloud & Local Storage
 *
 * Returns false when the database write actually failed. Callers must not
 * pretend success in that case: the old code ignored update/insert errors, so
 * an archive / no-supply change could live only in localStorage and never
 * reach the database or other devices.
 */
export async function saveBpclReportToCloud(payload: {
  dateStr: string;
  agentName: string;
  agentId?: string;
  checked_done: boolean;
  archived?: boolean;
  no_supply?: boolean;
  pending_bills: BpclBillItem[];
  online_bills: BpclBillItem[];
  raw_text?: string;
  checked_by?: string;
}): Promise<boolean> {
  const normName = payload.agentName.trim().toUpperCase();
  const nowIso = new Date().toISOString();
  let rollbackLocal: (() => void) | null = null;

  try {
    // Read the current row first so we can:
    //  a) preserve archive / no-supply when a caller (the BPCL paste modal)
    //     does not pass them, and
    //  b) update the right row instead of inserting a duplicate.
    const existing = await findSettlementRowForAgent(
      payload.dateStr,
      payload.agentName,
      payload.agentId
    );
    const previous =
      extractBpclReportFromNotes(existing?.notes) ||
      getLocalBpclReport(payload.dateStr, normName);

    // `undefined` = caller does not care; true/false = explicit operator action.
    const archived =
      payload.archived !== undefined ? payload.archived : previous?.archived;
    const noSupply =
      payload.no_supply !== undefined ? payload.no_supply : previous?.no_supply;

    const reportData: BpclReportData = {
      agent_name: normName,
      agent_id: payload.agentId,
      report_date: payload.dateStr,
      checked_done: payload.checked_done,
      checked_at: payload.checked_done ? nowIso : undefined,
      checked_by: payload.checked_by || localStorage.getItem('bgcls_agent_name') || 'Staff',
      archived,
      no_supply: noSupply,
      pending_bills: payload.pending_bills,
      online_bills: payload.online_bills,
      raw_text: payload.raw_text,
      updated_at: nowIso,
    };

    // 1. Cache locally with the final flag values.
    setLocalBpclReport(payload.dateStr, normName, reportData);

    // If the database write fails, the local cache must not keep claiming a
    // status the database never received.
    rollbackLocal = () => {
      try {
        if (previous) {
          setLocalBpclReport(payload.dateStr, normName, previous);
        } else {
          localStorage.removeItem(getStorageKey(payload.dateStr, normName));
        }
      } catch (_) {}
    };

    // 2. Update the existing settlement row.
    if (existing) {
      let current = existing;
      let rowWasDeleted = false;

      // Optimistic-concurrency retry: if the day-end scanner wrote new notes
      // between our read and write, re-read and merge instead of overwriting
      // the fresher scanned bills / flags.
      for (let attempt = 0; attempt < 3; attempt++) {
        const attemptIso = new Date().toISOString();
        reportData.updated_at = attemptIso;
        const updatedNotes = mergeBpclIntoNotes(current.notes, reportData);

        let updateQuery = staffDb
          .from('staff_cylinder_settlements')
          .update({
            notes: updatedNotes,
            updated_at: attemptIso,
          })
          .eq('id', current.id);

        if (current.updated_at) {
          updateQuery = updateQuery.eq('updated_at', current.updated_at);
        }

        const { data, error } = await updateQuery;

        if (error) {
          console.error('Failed to save BPCL report (update):', error.message);
          rollbackLocal?.();
          return false;
        }

        const updatedRowCount = Array.isArray(data) ? data.length : 1;
        if (updatedRowCount > 0) {
          setLocalBpclReport(payload.dateStr, normName, reportData);
          await finishBpclSave(payload.dateStr, normName, reportData);
          return true;
        }

        // 0 rows: either a concurrent write changed updated_at, or the row was
        // deleted / the timestamp filter did not match due to serialization
        // precision. Re-read before deciding.
        const fresh = await findSettlementRowForAgent(
          payload.dateStr,
          payload.agentName,
          payload.agentId
        );
        if (!fresh) {
          rowWasDeleted = true;
          break;
        }

        if (fresh.updated_at === current.updated_at) {
          // The row is exactly as we read it, so the timestamp condition was
          // the blocker. Retry without it (still safe: nothing changed).
          const fallbackIso = new Date().toISOString();
          const fallbackNotes = mergeBpclIntoNotes(fresh.notes, reportData);
          const { data: fallbackData, error: fallbackError } = await staffDb
            .from('staff_cylinder_settlements')
            .update({ notes: fallbackNotes, updated_at: fallbackIso })
            .eq('id', fresh.id);

          if (
            !fallbackError &&
            (!Array.isArray(fallbackData) || fallbackData.length > 0)
          ) {
            reportData.updated_at = fallbackIso;
            setLocalBpclReport(payload.dateStr, normName, reportData);
            await finishBpclSave(payload.dateStr, normName, reportData);
            return true;
          }

          console.error(
            'Failed to save BPCL report (fallback update):',
            fallbackError?.message || 'no row updated'
          );
          rollbackLocal?.();
          return false;
        }

        current = fresh;
      }

      if (!rowWasDeleted) {
        console.error('Failed to save BPCL report: the row kept changing, please retry');
        rollbackLocal?.();
        return false;
      }
      // Row disappeared â†’ fall through and insert a fresh one.
    }

    // 3. No row yet: create one so the flag/report has somewhere to live.
    const insertNotes = mergeBpclIntoNotes(existing?.notes, reportData);
    const insertPayload = {
      settlement_date: payload.dateStr,
      agent_id: payload.agentId || null,
      agent_name: normName,
      cylinder_price: 994,
      supplied_cylinders: 0,
      cash_cylinders: 0,
      online_cylinders: payload.online_bills.length,
      upi_cylinders: 0,
      due_cylinders: 0,
      returned_full_cylinders: 0,
      empty_cylinders: 0,
      expected_cash: 0,
      actual_cash: 0,
      cash_difference: 0,
      online_amount: 0,
      upi_amount: 0,
      total_amount: 0,
      status: 'PENDING',
      notes: insertNotes,
      updated_at: reportData.updated_at || nowIso,
    };

    const { error: insertError } = await staffDb
      .from('staff_cylinder_settlements')
      .insert(insertPayload);

    if (!insertError) {
      await finishBpclSave(payload.dateStr, normName, reportData);
      return true;
    }

    // Concurrent insert by another device: unique(settlement_date, agent_id).
    // Re-read and update that row instead of losing the change.
    const isUniqueViolation =
      insertError.code === '23505' ||
      /duplicate key|unique constraint/i.test(insertError.message || '');
    if (isUniqueViolation) {
      const retry = await findSettlementRowForAgent(
        payload.dateStr,
        payload.agentName,
        payload.agentId
      );
      if (retry) {
        const retryIso = new Date().toISOString();
        reportData.updated_at = retryIso;
        const { data: retryData, error: retryError } = await staffDb
          .from('staff_cylinder_settlements')
          .update({
            notes: mergeBpclIntoNotes(retry.notes, reportData),
            updated_at: retryIso,
          })
          .eq('id', retry.id);

        if (!retryError && (!Array.isArray(retryData) || retryData.length > 0)) {
          setLocalBpclReport(payload.dateStr, normName, reportData);
          await finishBpclSave(payload.dateStr, normName, reportData);
          return true;
        }
        console.error(
          'Failed to save BPCL report (retry update):',
          retryError?.message || 'row disappeared'
        );
        rollbackLocal?.();
        return false;
      }
    }

    console.error('Failed to save BPCL report (insert):', insertError.message);
    rollbackLocal?.();
    return false;
  } catch (err) {
    console.warn('Failed to save BPCL report to cloud:', err);
    rollbackLocal?.();
    return false;
  }
}

/**
 * Persist a BPCL report and throw when the database write fails. Used by the
 * bill-level actions so their UI try/catch shows a real error instead of
 * pretending the bill was saved.
 */
async function saveBpclOrThrow(
  payload: Parameters<typeof saveBpclReportToCloud>[0]
): Promise<void> {
  const saved = await saveBpclReportToCloud(payload);
  if (!saved) {
    throw new Error('Could not save the BPCL bill to the database. Please retry.');
  }
}

/**
 * Add a single BPCL bill manually (Pending or Online)
 */
export async function addBpclBillManually(
  dateStr: string,
  agentName: string,
  bill: BpclBillItem,
  agentId?: string
): Promise<BpclReportData> {
  const normName = agentName.trim().toUpperCase();
  const current = (await fetchBpclReport(dateStr, normName, agentId)) || {
    agent_name: normName,
    agent_id: agentId,
    report_date: dateStr,
    checked_done: true,
    pending_bills: [],
    online_bills: [],
  };

  const updatedPending = [...current.pending_bills];
  const updatedOnline = [...current.online_bills];

  if (bill.type === 'PENDING') {
    // Remove if already exists to avoid duplicates, then prepend
    const idx = updatedPending.findIndex(
      (b) => b.consumer_number.toLowerCase() === bill.consumer_number.toLowerCase()
    );
    if (idx >= 0) updatedPending.splice(idx, 1);
    updatedPending.unshift(bill);
  } else {
    const idx = updatedOnline.findIndex(
      (b) => b.consumer_number.toLowerCase() === bill.consumer_number.toLowerCase()
    );
    if (idx >= 0) updatedOnline.splice(idx, 1);
    updatedOnline.unshift(bill);
  }

  const updatedRawText = appendBillToRawText(current.raw_text, bill);

  const updatedReport: BpclReportData = {
    ...current,
    checked_done: true,
    pending_bills: updatedPending,
    online_bills: updatedOnline,
    raw_text: updatedRawText,
    updated_at: new Date().toISOString(),
  };

  await saveBpclOrThrow({
    dateStr,
    agentName: normName,
    agentId,
    checked_done: true,
    pending_bills: updatedPending,
    online_bills: updatedOnline,
    raw_text: updatedRawText,
    checked_by: localStorage.getItem('bgcls_agent_name') || 'Staff',
  });

  return updatedReport;
}

/**
 * Update an existing BPCL bill (edit details, or switch between PENDING and ONLINE)
 */
export async function updateBpclBill(
  dateStr: string,
  agentName: string,
  originalConsumerNumber: string,
  originalType: 'PENDING' | 'ONLINE',
  updatedBill: BpclBillItem,
  agentId?: string
): Promise<BpclReportData> {
  const normName = agentName.trim().toUpperCase();
  const current = (await fetchBpclReport(dateStr, normName, agentId)) || {
    agent_name: normName,
    agent_id: agentId,
    report_date: dateStr,
    checked_done: true,
    pending_bills: [],
    online_bills: [],
  };

  const origNum = originalConsumerNumber.trim().toLowerCase();

  // Remove the original bill from its list
  let updatedPending = current.pending_bills.filter(
    (b) => !(b.consumer_number.trim().toLowerCase() === origNum && b.type === originalType)
  );
  let updatedOnline = current.online_bills.filter(
    (b) => !(b.consumer_number.trim().toLowerCase() === origNum && b.type === originalType)
  );

  // Add the updated bill to the target list (handles switching category if type changed)
  if (updatedBill.type === 'PENDING') {
    // Avoid duplicate in target list
    updatedPending = updatedPending.filter(
      (b) => b.consumer_number.trim().toLowerCase() !== updatedBill.consumer_number.trim().toLowerCase()
    );
    updatedPending.unshift(updatedBill);
  } else {
    updatedOnline = updatedOnline.filter(
      (b) => b.consumer_number.trim().toLowerCase() !== updatedBill.consumer_number.trim().toLowerCase()
    );
    updatedOnline.unshift(updatedBill);
  }

  let updatedRawText = removeBillFromRawText(
    current.raw_text,
    originalConsumerNumber,
    originalType
  );
  // Converting a pending bill to online: drop the old online block as well so the
  // edited bill's new status is the single source of truth (prevents it from being
  // re-added to pending on the next parse).
  if (originalType === 'PENDING' && updatedBill.type === 'ONLINE') {
    updatedRawText = removeBillFromRawText(
      updatedRawText,
      originalConsumerNumber,
      'ONLINE'
    );
  }
  updatedRawText = appendBillToRawText(updatedRawText, updatedBill);

  const updatedReport: BpclReportData = {
    ...current,
    checked_done: true,
    pending_bills: updatedPending,
    online_bills: updatedOnline,
    raw_text: updatedRawText,
    updated_at: new Date().toISOString(),
  };

  await saveBpclOrThrow({
    dateStr,
    agentName: normName,
    agentId,
    checked_done: current.checked_done,
    pending_bills: updatedPending,
    online_bills: updatedOnline,
    raw_text: updatedRawText,
    checked_by: localStorage.getItem('bgcls_agent_name') || 'Staff',
  });

  return updatedReport;
}

/**
 * Delete a single BPCL bill (Pending or Online)
 */
export async function deleteBpclBill(
  dateStr: string,
  agentName: string,
  consumerNumber: string,
  billType: 'PENDING' | 'ONLINE',
  agentId?: string
): Promise<BpclReportData> {
  const normName = agentName.trim().toUpperCase();
  const current = (await fetchBpclReport(dateStr, normName, agentId)) || {
    agent_name: normName,
    agent_id: agentId,
    report_date: dateStr,
    checked_done: true,
    pending_bills: [],
    online_bills: [],
  };

  const cleanNum = consumerNumber.trim().toLowerCase();
  const updatedPending = billType === 'PENDING'
    ? current.pending_bills.filter((b) => b.consumer_number.trim().toLowerCase() !== cleanNum)
    : current.pending_bills;
  let updatedOnline = billType === 'ONLINE'
    ? current.online_bills.filter((b) => b.consumer_number.trim().toLowerCase() !== cleanNum)
    : current.online_bills;

  // An online-paid bill also sits in online_bills with a status like
  // "Online Paid - Pending". If we only remove the raw pending block, the
  // sanitizer re-adds the online copy from online_bills and its Pending status
  // makes the parser put it back into the pending list. Mark the surviving
  // online copy as delivered so the deletion sticks everywhere.
  if (billType === 'PENDING') {
    updatedOnline = updatedOnline.map((b) =>
      b.consumer_number.trim().toLowerCase() === cleanNum
        ? { ...b, status: 'Online Bill (Delivery Done)' }
        : b
    );
  }

  let updatedRawText = removeBillFromRawText(current.raw_text, consumerNumber, billType);

  // An online-paid bill is shown in both lists. When its pending entry is deleted,
  // mark the online entry as delivered so the parser does not re-create it as pending.
  if (
    billType === 'PENDING' &&
    updatedOnline.some((b) => b.consumer_number.trim().toLowerCase() === cleanNum)
  ) {
    updatedRawText = markBillStatusInRawText(
      updatedRawText,
      consumerNumber,
      'Online Bill (Delivery Done)'
    );
  }

  const updatedReport: BpclReportData = {
    ...current,
    pending_bills: updatedPending,
    online_bills: updatedOnline,
    raw_text: updatedRawText,
    updated_at: new Date().toISOString(),
  };

  await saveBpclOrThrow({
    dateStr,
    agentName: normName,
    agentId,
    checked_done: current.checked_done,
    pending_bills: updatedPending,
    online_bills: updatedOnline,
    raw_text: updatedRawText,
    checked_by: localStorage.getItem('bgcls_agent_name') || 'Staff',
  });

  return updatedReport;
}

/**
 * 1-Click "Delivered & Clear" for a Pending Bill:
 * Clears it from pending_bills, and if it was an online paid bill (PayNBook/Online),
 * ensures it is preserved in online_bills as "Online Bill (Delivery Done)" so it's
 * counted in Xerox Online export and never lost!
 */
export async function clearPendingBillAndMarkDelivered(
  dateStr: string,
  agentName: string,
  consumerNumber: string,
  agentId?: string
): Promise<BpclReportData> {
  const normName = agentName.trim().toUpperCase();
  const current = (await fetchBpclReport(dateStr, normName, agentId)) || {
    agent_name: normName,
    agent_id: agentId,
    report_date: dateStr,
    checked_done: true,
    pending_bills: [],
    online_bills: [],
  };

  const cleanNum = consumerNumber.trim().toLowerCase();
  const pendingBill = current.pending_bills.find(
    (b) => b.consumer_number.trim().toLowerCase() === cleanNum
  );
  const updatedPending = current.pending_bills.filter(
    (b) => b.consumer_number.trim().toLowerCase() !== cleanNum
  );

  let updatedOnline = [...current.online_bills];
  const isOnlinePaid = pendingBill && (
    /PayNBook|Online/i.test(pendingBill.refill_type || '') ||
    /Online Paid/i.test(pendingBill.status || '')
  );

  if (isOnlinePaid && pendingBill) {
    const existingIdx = updatedOnline.findIndex(
      (b) => b.consumer_number.trim().toLowerCase() === cleanNum
    );
    if (existingIdx >= 0) {
      updatedOnline[existingIdx] = {
        ...updatedOnline[existingIdx],
        status: 'Online Bill (Delivery Done)',
      };
    } else {
      updatedOnline.unshift({
        ...pendingBill,
        status: 'Online Bill (Delivery Done)',
        type: 'ONLINE',
      });
    }
  }

  let updatedRawText = removeBillFromRawText(current.raw_text, consumerNumber, 'PENDING');
  if (isOnlinePaid && pendingBill) {
    const onlineCopyExists = updatedOnline.some(
      (b) => b.consumer_number.trim().toLowerCase() === cleanNum
    );
    if (onlineCopyExists) {
      // Update the existing online block instead of appending a duplicate.
      updatedRawText = markBillStatusInRawText(
        updatedRawText,
        consumerNumber,
        'Online Bill (Delivery Done)'
      );
    }
    if (!rawTextContainsConsumer(updatedRawText, consumerNumber)) {
      updatedRawText = appendBillToRawText(updatedRawText, {
        ...pendingBill,
        status: 'Online Bill (Delivery Done)',
        type: 'ONLINE',
      });
    }
  }

  const updatedReport: BpclReportData = {
    ...current,
    pending_bills: updatedPending,
    online_bills: updatedOnline,
    raw_text: updatedRawText,
    updated_at: new Date().toISOString(),
  };

  await saveBpclOrThrow({
    dateStr,
    agentName: normName,
    agentId,
    checked_done: current.checked_done,
    pending_bills: updatedPending,
    online_bills: updatedOnline,
    raw_text: updatedRawText,
    checked_by: localStorage.getItem('bgcls_agent_name') || 'Staff',
  });

  return updatedReport;
}

/**
 * Bulk clear pending bills.
 *
 * Removes the given consumer numbers from pending_bills ONLY. online_bills is
 * passed through untouched, so online-paid bills keep exactly the entries and
 * statuses they already had. Completed deliveries / day-end counts are not
 * affected either. One read + one cloud write for the whole batch.
 */
export async function clearPendingBillsBulk(params: {
  dateStr: string;
  agentName: string;
  agentId?: string;
  consumerNumbers: string[];
}): Promise<{ report: BpclReportData; cleared: BpclBillItem[] }> {
  const normName = params.agentName.trim().toUpperCase();
  const targets = new Set(
    params.consumerNumbers
      .map((n) => String(n || '').trim().toLowerCase())
      .filter(Boolean)
  );

  const current = (await fetchBpclReport(params.dateStr, normName, params.agentId)) || {
    agent_name: normName,
    agent_id: params.agentId,
    report_date: params.dateStr,
    checked_done: true,
    pending_bills: [],
    online_bills: [],
  };

  if (targets.size === 0 || current.pending_bills.length === 0) {
    return { report: current, cleared: [] };
  }

  const cleared = current.pending_bills.filter((b) =>
    targets.has(b.consumer_number.trim().toLowerCase())
  );

  if (cleared.length === 0) {
    return { report: current, cleared: [] };
  }

  const updatedPending = current.pending_bills.filter(
    (b) => !targets.has(b.consumer_number.trim().toLowerCase())
  );

  // Online bills are preserved, but an online-paid bill that was in the
  // cleared pending set must now be marked delivered. Otherwise the sanitizer
  // re-adds its online copy with a "...Pending" status and the report counts it
  // as pending again.
  const updatedOnline = current.online_bills.map((b) =>
    targets.has(b.consumer_number.trim().toLowerCase())
      ? { ...b, status: 'Online Bill (Delivery Done)' }
      : b
  );

  // Remove each cleared bill from the pending section of the stored report text,
  // then mark the surviving online copy as delivered so a later paste/update
  // cannot resurrect it as pending.
  let updatedRawText = current.raw_text;
  for (const bill of cleared) {
    updatedRawText = removeBillFromRawText(updatedRawText, bill.consumer_number, 'PENDING');
  }
  for (const bill of cleared) {
    const key = bill.consumer_number.trim().toLowerCase();
    const stillOnline = updatedOnline.some(
      (b) => b.consumer_number.trim().toLowerCase() === key
    );
    if (stillOnline) {
      updatedRawText = markBillStatusInRawText(
        updatedRawText,
        bill.consumer_number,
        'Online Bill (Delivery Done)'
      );
    }
  }
  updatedRawText = sanitizeRawTextWithActiveBills(
    updatedRawText,
    updatedPending,
    updatedOnline
  );

  const updatedReport: BpclReportData = {
    ...current,
    pending_bills: updatedPending,
    online_bills: updatedOnline,
    raw_text: updatedRawText,
    updated_at: new Date().toISOString(),
  };

  const saved = await saveBpclReportToCloud({
    dateStr: params.dateStr,
    agentName: normName,
    agentId: params.agentId,
    checked_done: current.checked_done,
    archived: current.archived,
    no_supply: current.no_supply,
    pending_bills: updatedPending,
    online_bills: updatedOnline,
    raw_text: updatedRawText,
    checked_by: localStorage.getItem('bgcls_agent_name') || 'Staff',
  });

  if (!saved) {
    // saveBpclReportToCloud caches locally before the cloud write. On failure,
    // restore the pre-clear cache so an offline reload cannot show a phantom clear.
    try {
      setLocalBpclReport(params.dateStr, normName, current);
    } catch (_) {}
    throw new Error('Could not save cleared bills to the database. Nothing was removed.');
  }

  return { report: updatedReport, cleared };
}

/**
 * Fast 1-click toggle for "Bills Checked Done"
 */
export async function toggleBillsCheckedDone(
  dateStr: string,
  agentName: string,
  agentId?: string,
  explicitStatus?: boolean
): Promise<boolean> {
  const normName = agentName.trim().toUpperCase();
  const current = (await fetchBpclReport(dateStr, normName, agentId)) || {
    agent_name: normName,
    agent_id: agentId,
    report_date: dateStr,
    checked_done: false,
    pending_bills: [],
    online_bills: [],
  };

  const nextStatus = explicitStatus !== undefined ? explicitStatus : !current.checked_done;

  return saveBpclReportToCloud({
    dateStr,
    agentName: normName,
    agentId,
    checked_done: nextStatus,
    archived: current.archived,
    no_supply: current.no_supply,
    pending_bills: current.pending_bills,
    online_bills: current.online_bills,
    raw_text: current.raw_text,
    checked_by: localStorage.getItem('bgcls_agent_name') || 'Staff',
  });
}

/**
 * Fast 1-click toggle for Delivery Boy "Archived / Completed" status
 */
export async function toggleBoyArchived(
  dateStr: string,
  agentName: string,
  agentId?: string,
  explicitStatus?: boolean
): Promise<boolean> {
  const normName = agentName.trim().toUpperCase();
  const current = (await fetchBpclReport(dateStr, normName, agentId)) || {
    agent_name: normName,
    agent_id: agentId,
    report_date: dateStr,
    checked_done: false,
    pending_bills: [],
    online_bills: [],
  };

  const nextStatus = explicitStatus !== undefined ? explicitStatus : !current.archived;

  return saveBpclReportToCloud({
    dateStr,
    agentName: normName,
    agentId,
    checked_done: current.checked_done,
    archived: nextStatus,
    no_supply: nextStatus ? false : current.no_supply,
    pending_bills: current.pending_bills,
    online_bills: current.online_bills,
    raw_text: current.raw_text,
    checked_by: localStorage.getItem('bgcls_agent_name') || 'Staff',
  });
}

/**
 * Fast 1-click toggle for Delivery Boy "No Supply Today" status
 */
export async function toggleBoyNoSupply(
  dateStr: string,
  agentName: string,
  agentId?: string,
  explicitStatus?: boolean
): Promise<boolean> {
  const normName = agentName.trim().toUpperCase();
  const current = (await fetchBpclReport(dateStr, normName, agentId)) || {
    agent_name: normName,
    agent_id: agentId,
    report_date: dateStr,
    checked_done: false,
    pending_bills: [],
    online_bills: [],
  };

  const nextStatus = explicitStatus !== undefined ? explicitStatus : !current.no_supply;

  return saveBpclReportToCloud({
    dateStr,
    agentName: normName,
    agentId,
    checked_done: current.checked_done,
    archived: nextStatus ? false : current.archived, // If marked no-supply, clear archived
    no_supply: nextStatus,
    pending_bills: current.pending_bills,
    online_bills: current.online_bills,
    raw_text: current.raw_text,
    checked_by: localStorage.getItem('bgcls_agent_name') || 'Staff',
  });
}

