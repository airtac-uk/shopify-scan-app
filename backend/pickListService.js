const fetch = require('node-fetch');
const { isHypArLineItem } = require('./hypArProductionService');
const { resolveHypGrip } = require('./hypGripService');

const DEFAULT_SHEET_ID = '12rubfiCDcpz2Vb5AFxaHuXwu0b-ac6Gpu_18iu3IxRQ';
const DEFAULT_GID = '0';
const DEFAULT_SHEET_NAME = 'PICK LIST BY SKU';
const CACHE_TTL_MS = 5 * 60 * 1000;
const PICKABLE_TYPES = new Set(['DROP IN', 'RACKED']);
const DESK_TYPE = 'DESK ITEM';
const NOTE_PRIORITY_HEADERS = ['LOCATION', 'SKU', 'PICK'];
const TYPE_ORDER = ['RACKED', 'DROP IN', 'DESK ITEM', '3RD PARTY'];
const TYPE_ORDER_INDEX = new Map(TYPE_ORDER.map((type, index) => [type, index]));
const COMBINED_WAITING_PARTS_TYPE = 'GROUP ADAPTER / SLS';

let cachedSheet = null;
let cacheExpiresAt = 0;
let forceNextSheetFetch = false;
let sheetInvalidationVersion = 0;

function normalizeSku(value) {
  return String(value || '').trim().toUpperCase();
}

function normalizeHeader(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function normalizePickType(value) {
  return String(value || '').trim().toUpperCase() || 'UNKNOWN';
}

function getWaitingPartsTypeGroup(value) {
  const normalized = normalizePickType(value);
  if (normalized === 'UNKNOWN') return normalized;
  if (normalized === 'SLS' || normalized.includes('GROUP ADAPTER')) {
    return COMBINED_WAITING_PARTS_TYPE;
  }
  return normalized;
}

function getTypeSortRank(type) {
  return TYPE_ORDER_INDEX.has(type) ? TYPE_ORDER_INDEX.get(type) : Number.MAX_SAFE_INTEGER;
}

function normalizeBundleGroupId(value) {
  return String(value || '').trim();
}

const NOTE_QUANTITY_PATTERNS = [
  /\b(\d{1,3})\s*(?:PCS?|PIECES?)\b/gi,
  /\b(?:QTY|QUANTITY)\s*[:=\-]?\s*(\d{1,3})\b/gi,
  /(?<![A-Z0-9])X\s*(\d{1,3})(?![A-Z0-9])/gi,
  /(?<![A-Z0-9])(\d{1,3})\s*X(?![A-Z0-9])/gi,
];

function getNoteQuantityMultiplier(note) {
  let multiplier = 1;
  for (const pattern of NOTE_QUANTITY_PATTERNS) {
    for (const match of String(note || '').matchAll(pattern)) {
      multiplier = Math.max(multiplier, Number(match[1]));
    }
  }
  return multiplier;
}

function parsePositiveInteger(value) {
  const normalized = String(value || '').trim();
  if (!normalized) return 0;

  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return 0;

  return Math.max(0, Math.floor(parsed));
}

function parseComponentCellValue(value, skuSet = new Set()) {
  const rawValue = String(value || '').trim();
  if (!rawValue) return null;

  const exactSku = normalizeSku(rawValue);
  if (skuSet.has(exactSku)) {
    return { sku: exactSku, quantityMultiplier: 1 };
  }

  const patterns = [
    { regex: /^(.*?)\s*\|\s*QTY\s*(\d+)\s*$/i, skuIndex: 1, multiplierIndex: 2 },
    { regex: /^(.*?)\s+(?:QTY|QUANTITY)\s*(\d+)\s*$/i, skuIndex: 1, multiplierIndex: 2 },
    { regex: /^(.*?)\s*(?:\(|\[)?\s*(?:X|×|\*)\s*(\d+)\s*(?:\)|\])?\s*$/i, skuIndex: 1, multiplierIndex: 2 },
    { regex: /^(\d+)\s*(?:X|×|\*)\s+(.+)$/i, skuIndex: 2, multiplierIndex: 1 },
  ];

  for (const pattern of patterns) {
    const match = rawValue.match(pattern.regex);
    if (!match) continue;

    const skuCandidate = normalizeSku(match[pattern.skuIndex]);
    const multiplier = Math.max(1, Math.floor(Number(match[pattern.multiplierIndex]) || 1));

    if (!skuCandidate) continue;
    if (skuSet.size > 0 && !skuSet.has(skuCandidate)) continue;

    return {
      sku: skuCandidate,
      quantityMultiplier: multiplier,
    };
  }

  return { sku: exactSku, quantityMultiplier: 1 };
}

function parseGoogleVizJson(text) {
  const startIndex = text.indexOf('{');
  const endIndex = text.lastIndexOf('}');

  if (startIndex === -1 || endIndex === -1 || endIndex <= startIndex) {
    throw new Error('Unexpected Google Sheets response format');
  }

  const jsonString = text.slice(startIndex, endIndex + 1);
  return JSON.parse(jsonString);
}

function getCellValue(cell) {
  if (!cell) return '';
  if (Object.prototype.hasOwnProperty.call(cell, 'v') && cell.v != null) {
    return String(cell.v).trim();
  }
  if (Object.prototype.hasOwnProperty.call(cell, 'f') && cell.f != null) {
    return String(cell.f).trim();
  }
  return '';
}

function getSheetsApiCellValue(cell) {
  if (!cell) return '';

  const effective = cell.effectiveValue || cell.userEnteredValue || {};

  if (Object.prototype.hasOwnProperty.call(effective, 'stringValue')) {
    return String(effective.stringValue).trim();
  }
  if (Object.prototype.hasOwnProperty.call(effective, 'numberValue')) {
    return String(effective.numberValue).trim();
  }
  if (Object.prototype.hasOwnProperty.call(effective, 'boolValue')) {
    return effective.boolValue ? 'TRUE' : 'FALSE';
  }
  if (Object.prototype.hasOwnProperty.call(effective, 'formulaValue')) {
    return String(effective.formulaValue).trim();
  }

  return '';
}

function pickPrimaryNote(notes = []) {
  if (!notes.length) return '';

  for (const header of NOTE_PRIORITY_HEADERS) {
    const match = notes.find((entry) => entry.header === header);
    if (match) return match.note;
  }

  const plMatch = notes.find((entry) => /^PL\d+$/.test(entry.header));
  if (plMatch) return plMatch.note;

  return notes[0].note;
}

function buildRowNotesFromSheetsApi(tableData) {
  const rows = tableData?.sheets?.[0]?.data?.[0]?.rowData || [];
  if (rows.length === 0) {
    return new Map();
  }

  const headers = (rows[0].values || []).map((cell) =>
    normalizeHeader(getSheetsApiCellValue(cell))
  );
  const skuIdx = headers.findIndex((h) => h === 'SKU');
  if (skuIdx < 0) {
    return new Map();
  }

  const notesByRowSku = new Map();

  for (let i = 1; i < rows.length; i += 1) {
    const values = rows[i].values || [];
    const rowSku = normalizeSku(getSheetsApiCellValue(values[skuIdx]));
    if (!rowSku) continue;
    const payload = { note: '', notes: [], componentNotes: new Map() };

    for (let colIdx = 0; colIdx < values.length; colIdx += 1) {
      const rawNote = String(values[colIdx]?.note || '').trim();
      if (!rawNote) continue;

      const header = headers[colIdx] || `COL${colIdx + 1}`;
      // A PL note describes this component occurrence in this parent row.
      // The same component can have different quantities in other rows.
      if (/^PL\d+$/.test(header)) {
        payload.componentNotes.set(header, rawNote);
      } else {
        payload.notes.push({ header, note: rawNote });
      }
    }
    payload.note = pickPrimaryNote(payload.notes);
    // Match buildRowsFromTable: the last row for a repeated parent SKU wins.
    notesByRowSku.set(rowSku, payload);
  }

  return notesByRowSku;
}

function buildRowsFromTable(table) {
  const rows = table?.rows || [];
  let headers = (table?.cols || []).map((col) => normalizeHeader(col?.label || col?.id || ''));
  let dataStartIndex = 0;

  // Fallback for payloads that do not expose column labels.
  if (!headers.some(Boolean)) {
    if (rows.length === 0) {
      throw new Error('Google Sheet has no rows');
    }
    headers = (rows[0].c || []).map((cell) => normalizeHeader(getCellValue(cell)));
    dataStartIndex = 1;
  }

  const skuIdx = headers.findIndex((h) => h === 'SKU');
  const pickIdx = headers.findIndex((h) => h === 'PICK');
  const typeIdx = headers.findIndex((h) => h === 'TYPE');
  const locationIdx = headers.findIndex((h) => h === 'LOCATION');
  const secondaryLocationIdx = headers.findIndex((h) => h === 'SECONDARYLOCATION');
  const showPickIdx = headers.findIndex((h) => h === 'SHOWPICK');
  const rsqIdx = headers.findIndex((h) => h === 'RSQ');
  const reworkIdx = headers.findIndex((h) => h === 'REWORK');
  const cageIdx = headers.includes('CAGE') ? headers.indexOf('CAGE') : headers.indexOf('REQUIRESCAGE');
  const skipFdmLookaheadIdx = headers.findIndex((h) => h === 'SKIPFDMLOOKAHEAD');
  const titleIdx = headers.findIndex((h) => (
    h === 'TITLE'
    || h === 'NAME'
    || h === 'PRODUCT'
    || h === 'PRODUCTNAME'
    || h === 'PRODUCTTITLE'
    || h === 'DESCRIPTION'
  ));
  const plIndexes = headers
    .map((h, idx) => ({ h, idx }))
    .filter((item) => /^PL\d+$/.test(item.h))
    .sort((a, b) => Number(a.h.slice(2)) - Number(b.h.slice(2)))
    .map((item) => item.idx);

  if (skuIdx < 0) {
    throw new Error(`Could not find SKU column in Google Sheet. Headers: ${JSON.stringify(headers)}`);
  }

  const skuMap = new Map();

  for (let i = dataStartIndex; i < rows.length; i += 1) {
    const rowCells = rows[i].c || [];
    const sku = normalizeSku(getCellValue(rowCells[skuIdx]));
    if (!sku) continue;

    const pickType = pickIdx >= 0 ? String(getCellValue(rowCells[pickIdx] || '')).trim().toUpperCase() : '';
    const type = typeIdx >= 0 ? String(getCellValue(rowCells[typeIdx] || '')).trim().toUpperCase() : '';
    const location = locationIdx >= 0 ? String(getCellValue(rowCells[locationIdx] || '')).trim() : '';
    const showPick = showPickIdx >= 0 ? String(getCellValue(rowCells[showPickIdx] || '')).trim() : '';
    const rsq = rsqIdx >= 0 ? parsePositiveInteger(getCellValue(rowCells[rsqIdx] || '')) : 0;
    const title = titleIdx >= 0 ? String(getCellValue(rowCells[titleIdx] || '')).trim() : '';
    const rawComponents = plIndexes
      .map((idx) => ({ value: getCellValue(rowCells[idx]), column: headers[idx] }))
      .filter((component) => component.value);

    skuMap.set(sku, {
      sku,
      pickType,
      type,
      title,
      location,
      secondaryLocation: secondaryLocationIdx >= 0 ? getCellValue(rowCells[secondaryLocationIdx]) : '',
      rsq,
      rework: reworkIdx >= 0 ? getCellValue(rowCells[reworkIdx]) : '',
      cage: cageIdx >= 0 ? getCellValue(rowCells[cageIdx]) : '',
      skipFdmLookahead: skipFdmLookaheadIdx >= 0
        && /^(?:yes|true)$/i.test(String(getCellValue(rowCells[skipFdmLookaheadIdx])).trim()),
      hideOwnPickRow: showPick.toUpperCase() === 'NO',
      components: [],
      componentItems: [],
      rawComponents,
      note: '',
    });
  }

  const skuSet = new Set(skuMap.keys());
  for (const row of skuMap.values()) {
    const componentItems = (Array.isArray(row.rawComponents) ? row.rawComponents : [])
      .map(({ value, column }) => ({ ...parseComponentCellValue(value, skuSet), column, note: '' }))
      .filter((component) => component?.sku);

    row.componentItems = componentItems;
    row.components = componentItems.map((component) => component.sku);
    delete row.rawComponents;
  }

  return { skuMap, sourceRowCount: skuMap.size };
}

async function fetchRowNotes({ sheetId, sheetName, apiKey }) {
  if (!apiKey) {
    return { notesByRowSku: new Map(), notesEnabled: false, notesLoaded: false };
  }

  const fields = [
    'sheets(data(rowData(values(note,effectiveValue,userEnteredValue))))',
  ].join(',');

  const url = [
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}`,
    `?includeGridData=true`,
    `&ranges=${encodeURIComponent(sheetName)}`,
    `&fields=${encodeURIComponent(fields)}`,
    `&key=${encodeURIComponent(apiKey)}`,
  ].join('');

  const response = await fetch(url);
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Sheets API note fetch failed (${response.status}): ${body}`);
  }

  const json = await response.json();
  const notesByRowSku = buildRowNotesFromSheetsApi(json);
  return { notesByRowSku, notesEnabled: true, notesLoaded: true };
}

async function fetchPickListSheet({ force = false } = {}) {
  const now = Date.now();
  const refreshSource = force || forceNextSheetFetch;
  const fetchVersion = sheetInvalidationVersion;
  if (!refreshSource && cachedSheet && now < cacheExpiresAt) {
    return cachedSheet;
  }

  const sheetId = process.env.PICKLIST_SHEET_ID || DEFAULT_SHEET_ID;
  const gid = process.env.PICKLIST_SHEET_GID || DEFAULT_GID;
  const sheetName = process.env.PICKLIST_SHEET_NAME || DEFAULT_SHEET_NAME;
  const baseUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:json&headers=1`;
  const fetchUrls = [];

  if (sheetName) {
    fetchUrls.push(`${baseUrl}&sheet=${encodeURIComponent(sheetName)}`);
  }
  if (gid) {
    fetchUrls.push(`${baseUrl}&gid=${gid}`);
  }
  fetchUrls.push(baseUrl);

  let built = null;
  let lastError = null;

  for (const url of fetchUrls) {
    try {
      const response = await fetch(refreshSource ? `${url}&_=${now}-${fetchVersion}` : url);
      if (!response.ok) {
        throw new Error(`Failed to fetch Google Sheet (${response.status})`);
      }

      const rawText = await response.text();
      const parsed = parseGoogleVizJson(rawText);
      built = buildRowsFromTable(parsed?.table);
      break;
    } catch (err) {
      lastError = err;
    }
  }

  if (!built) {
    throw new Error(`Failed to load pick list sheet. ${lastError ? lastError.message : 'Unknown error'}`);
  }

  const apiKey = String(process.env.GOOGLE_API_KEY || '').trim();
  let notesEnabled = Boolean(apiKey);
  let notesLoaded = false;
  let notesError = null;

  if (notesEnabled) {
    try {
      const noteResult = await fetchRowNotes({
        sheetId,
        sheetName,
        apiKey,
      });

      notesEnabled = noteResult.notesEnabled;
      notesLoaded = noteResult.notesLoaded;

      for (const [sku, row] of built.skuMap.entries()) {
        const notePayload = noteResult.notesByRowSku.get(sku);
        if (!notePayload) continue;
        row.note = notePayload.note || '';
        row.notes = notePayload.notes || [];
        row.componentItems.forEach((component) => {
          component.note = notePayload.componentNotes.get(component.column) || '';
        });
      }
    } catch (err) {
      notesError = err.message;
      console.error('Failed to fetch Google Sheet notes:', err);
    }
  }

  const sheet = {
    ...built,
    fetchedAt: new Date().toISOString(),
    notesEnabled,
    notesLoaded,
    notesError,
  };
  // An invalidation during this request belongs to a newer Sheet change.
  // Keep its refresh pending rather than caching this older response over it.
  if (fetchVersion === sheetInvalidationVersion) {
    cachedSheet = sheet;
    cacheExpiresAt = now + CACHE_TTL_MS;
    forceNextSheetFetch = false;
  }

  return sheet;
}

function classifyComponent(skuMap, sku) {
  const sheetRow = skuMap.get(sku);
  if (!sheetRow) {
    return {
      sku,
      type: 'UNKNOWN',
      typeRaw: '',
      location: '',
      note: '',
      rsq: 0,
      rework: '',
      cage: '',
      skipFdmLookahead: false,
      secondaryLocation: '',
      classification: 'review',
    };
  }

  const pickType = sheetRow.pickType || '';

  if (pickType === DESK_TYPE) {
    return {
      sku,
      type: pickType,
      typeRaw: sheetRow.type || '',
      location: sheetRow.location,
      note: sheetRow.note || '',
      rsq: sheetRow.rsq || 0,
      rework: sheetRow.rework || '',
      cage: sheetRow.cage || '',
      skipFdmLookahead: sheetRow.skipFdmLookahead === true,
      secondaryLocation: sheetRow.secondaryLocation || '',
      classification: 'desk',
    };
  }

  if (PICKABLE_TYPES.has(pickType)) {
    return {
      sku,
      type: pickType,
      typeRaw: sheetRow.type || '',
      location: sheetRow.location,
      note: sheetRow.note || '',
      rsq: sheetRow.rsq || 0,
      rework: sheetRow.rework || '',
      cage: sheetRow.cage || '',
      skipFdmLookahead: sheetRow.skipFdmLookahead === true,
      secondaryLocation: sheetRow.secondaryLocation || '',
      classification: 'pick',
    };
  }

  return {
    sku,
    type: pickType || 'UNKNOWN',
    typeRaw: sheetRow.type || '',
    location: sheetRow.location,
    note: sheetRow.note || '',
    rsq: sheetRow.rsq || 0,
    rework: sheetRow.rework || '',
    cage: sheetRow.cage || '',
    skipFdmLookahead: sheetRow.skipFdmLookahead === true,
    secondaryLocation: sheetRow.secondaryLocation || '',
    classification: 'review',
  };
}

function getSheetComponentItems(row) {
  return Array.isArray(row?.componentItems) && row.componentItems.length > 0
    ? row.componentItems
    : (row?.components || []).map((sku) => ({ sku, quantityMultiplier: 1, note: '' }));
}

function addPickCount(counts, sku, quantity, note) {
  const key = JSON.stringify([sku, note]);
  const existing = counts.get(key);
  counts.set(key, { sku, note, quantity: (existing?.quantity || 0) + quantity });
}

function addPieceCoverage(covered, sku, quantity, note) {
  const pieces = quantity * getNoteQuantityMultiplier(note);
  covered.set(sku, (covered.get(sku) || 0) + pieces);
}

// Each piece can satisfy one requirement. Keep row-specific instructions and
// multipliers where possible, but don't multiply a partially covered set again.
function addUncoveredPickCount(counts, covered, sku, quantity, note) {
  const available = covered?.get(sku) || 0;
  if (!available) {
    addPickCount(counts, sku, quantity, note);
    return quantity;
  }

  const multiplier = getNoteQuantityMultiplier(note);
  const required = quantity * multiplier;
  const credit = Math.min(available, required);
  covered.set(sku, available - credit);
  const remaining = required - credit;
  if (!remaining) return 0;
  if (remaining % multiplier === 0) {
    addPickCount(counts, sku, remaining / multiplier, note);
  } else {
    const instructions = NOTE_QUANTITY_PATTERNS.reduce((text, pattern) => text.replace(pattern, ''), note).trim();
    addPickCount(counts, sku, remaining, instructions);
  }
  // A cell's PCS note affects only that row, not its own descendants.
  return Math.max(0, quantity - credit);
}

function expandSkuRecursively({ skuMap, sku, quantity, outCounts, stackSet, note = null, excludeSku = '', directChildren }) {
  if (!sku || quantity <= 0 || sku === excludeSku) return;

  const row = skuMap.get(sku);
  const rowNote = note === null ? (row?.note || '') : note;
  // An ordered bundle child can also appear on a sibling's PL row. Its
  // ordered line already supplies that part and expands its own descendants.
  const expandQuantity = addUncoveredPickCount(outCounts, stackSet.size ? directChildren : null, sku, quantity, rowNote);
  if (!expandQuantity || stackSet.has(sku)) return;

  if (!row || !Array.isArray(row.components) || row.components.length === 0) {
    return;
  }

  stackSet.add(sku);

  for (const component of getSheetComponentItems(row)) {
    expandSkuRecursively({
      skuMap,
      sku: component.sku,
      quantity: expandQuantity * Math.max(1, Number(component.quantityMultiplier) || 1),
      outCounts,
      stackSet,
      excludeSku,
      directChildren,
      // An absent note here means no parent-row note, not a fallback to the
      // component's own sheet row or another occurrence elsewhere in the sheet.
      note: component.note || '',
    });
  }

  stackSet.delete(sku);
}

function mapCountsToDisplayRows({ skuMap, counts }) {
  const rows = Array.from(counts.values()).map(({ sku, quantity, note }) => {
    const meta = classifyComponent(skuMap, sku);
    return {
      sku,
      quantity,
      location: meta.location,
      pickType: meta.type,
      type: meta.type,
      typeRaw: meta.typeRaw || '',
      note,
      rsq: meta.rsq || 0,
      rework: meta.rework || '',
      cage: meta.cage || '',
      requiresCage: /^(?:yes|true)$/i.test(String(meta.cage || '').trim()),
      skipFdmLookahead: meta.skipFdmLookahead === true,
      secondaryLocation: meta.secondaryLocation || '',
      classification: meta.classification,
    };
  });

  rows.sort((a, b) => {
    const typeRankDiff = getTypeSortRank(a.type) - getTypeSortRank(b.type);
    if (typeRankDiff !== 0) return typeRankDiff;
    return a.sku.localeCompare(b.sku);
  });

  return {
    mustPick: rows.filter((r) => r.classification === 'pick'),
    deskItems: rows.filter((r) => r.classification === 'desk'),
    reviewItems: rows.filter((r) => r.classification === 'review'),
  };
}

function getLineItemNameCandidates(item = {}) {
  const title = String(item.title || '').trim();
  const variantTitle = String(item.variantTitle || '').trim();
  const candidates = [
    item.skuLookup,
    item.productName,
    item.name,
    title && variantTitle ? `${title} - ${variantTitle}` : '',
    title,
    variantTitle,
  ];

  return Array.from(new Set(candidates
    .map((value) => String(value || '').trim())
    .filter(Boolean)));
}

function findSkuBySheetTitle(skuMap, nameCandidates = []) {
  const normalizedCandidates = new Set(nameCandidates.map(normalizeSku).filter(Boolean));
  if (!normalizedCandidates.size) return '';

  for (const row of skuMap.values()) {
    if (normalizedCandidates.has(normalizeSku(row.title))) {
      return row.sku;
    }
  }

  return '';
}

function resolveLineItemSku({ skuMap, item }) {
  const directSku = normalizeSku(item?.sku);
  if (directSku) return { sku: directSku, fallbackUsed: false };

  const nameCandidates = getLineItemNameCandidates(item);
  const directNameMatch = nameCandidates
    .map(normalizeSku)
    .find((candidate) => candidate && skuMap.has(candidate));
  if (directNameMatch) return { sku: directNameMatch, fallbackUsed: true };

  const titleMatch = findSkuBySheetTitle(skuMap, nameCandidates);
  if (titleMatch) return { sku: titleMatch, fallbackUsed: true };

  const fallbackSku = normalizeSku(nameCandidates[0]);
  return { sku: fallbackSku, fallbackUsed: Boolean(fallbackSku) };
}

// Compare physical pieces within one Shopify group. Notes still belong to
// their own sheet cells, so a child with "2pcs" can cover two plain rows.
function getBundleExtras({ skuMap, sku, quantity, children }) {
  const covered = new Map();
  for (const counts of children) {
    for (const row of counts.values()) {
      addPieceCoverage(covered, row.sku, row.quantity, row.note);
    }
  }

  // Start at the parent's PL cells. The wrapper is never a pick. Apply the
  // same sibling rule here so a parent listing A and B cannot re-add B via A.
  const components = getSheetComponentItems(skuMap.get(sku)).map(part => ({
    sku: part.sku, note: part.note || '', quantity: quantity * Math.max(1, Number(part.quantityMultiplier) || 1),
  }));
  const directChildren = new Map();
  for (const part of components) addPieceCoverage(directChildren, part.sku, part.quantity, part.note);
  const parent = new Map();
  for (const part of components) {
    expandSkuRecursively({ skuMap, ...part, outCounts: parent, stackSet: new Set(), directChildren, excludeSku: sku });
  }
  const extras = new Map();
  for (const row of parent.values()) {
    addUncoveredPickCount(extras, covered, row.sku, row.quantity, row.note);
  }
  return extras;
}

function expandOrderPickLines({ skuMap, lineItems }) {
  const pickingItems = lineItems.flatMap((item, index) => {
    const selectedGrip = resolveHypGrip({ item, skuMap });
    const receiver = { ...item, selectedGrip };
    if (!selectedGrip?.sku) return [receiver];
    return [receiver, {
      id: `${item.id || `ORDER_LINE_${index}`}::HYP_GRIP`,
      sku: selectedGrip.sku,
      title: skuMap.get(selectedGrip.sku)?.title || selectedGrip.value,
      variantTitle: '',
      quantity: item.quantity,
      selectedGrip: null,
      sourceBundleGroup: item.bundleGroup,
      hypGripSource: {
        orderLineId: String(item.id || '').trim(),
        sku: item.sku || item.title || '',
        variantTitle: item.variantTitle || '',
      },
    }];
  });

  const lines = [];
  const bundles = new Map();
  for (const item of pickingItems) {
    const { sku, fallbackUsed } = resolveLineItemSku({ skuMap, item });
    const quantity = Number(item.quantity) || 0;
    if (!sku || quantity <= 0) continue;

    const counts = new Map();
    const group = item.bundleGroup || item.sourceBundleGroup;
    const id = normalizeBundleGroupId(group?.id);
    if (id && !bundles.has(id)) bundles.set(id, { group, children: [], directChildren: new Map() });
    const bundle = bundles.get(id);
    if (bundle) {
      if (!normalizeSku(bundle.group.variantSku) && normalizeSku(group.variantSku)) bundle.group = group;
      bundle.children.push(counts);
      addPieceCoverage(bundle.directChildren, sku, quantity, skuMap.get(sku)?.note);
    }
    lines.push({ item, sku, fallbackUsed, quantity, counts, bundle });
  }

  // Always expand the ordered children, including bundles without a SKU.
  for (const { item, sku, quantity, counts, bundle } of lines) {
    expandSkuRecursively({
      skuMap,
      sku,
      quantity,
      outCounts: counts,
      stackSet: new Set(),
      excludeSku: item.selectedGrip?.sku || '',
      directChildren: bundle?.directChildren,
    });
  }

  for (const [id, { group, children }] of bundles) {
    const sku = normalizeSku(group.variantSku);
    const quantity = parsePositiveInteger(group.quantity);
    if (!sku || !skuMap.has(sku) || !quantity) continue;
    const counts = getBundleExtras({ skuMap, sku, quantity, children });
    if (!counts.size) continue;
    lines.push({
      item: { id: `BUNDLE:${id}`, sku, title: 'Bundle extras', bundleGroup: group, bundleExtras: true },
      sku, quantity, fallbackUsed: false, counts,
    });
  }
  return lines;
}

function buildPickListForOrder({ skuMap, lineItems }) {
  const lineSummaries = [];
  const totalCounts = new Map();
  const groupMeta = new Map();
  const partSkus = new Set();
  const lines = expandOrderPickLines({ skuMap, lineItems });

  for (const [lineIndex, { item, sku, quantity, fallbackUsed, counts }] of lines.entries()) {
    // Work instructions also apply to bundle wrappers and parts hidden from picking.
    const bundleSku = normalizeSku(item.bundleGroup?.variantSku);
    if (bundleSku) partSkus.add(bundleSku);
    const lineCounts = new Map();
    for (const [key, entry] of counts) {
      partSkus.add(entry.sku);
      if (skuMap.get(entry.sku)?.hideOwnPickRow) continue;
      lineCounts.set(key, entry);
      addPickCount(totalCounts, entry.sku, entry.quantity, entry.note);
    }
    const grouped = mapCountsToDisplayRows({ skuMap, counts: lineCounts });
    const builderGrouped = mapCountsToDisplayRows({ skuMap, counts });
    const builderItems = [
      ...builderGrouped.mustPick,
      ...builderGrouped.deskItems,
      ...builderGrouped.reviewItems,
    ].filter((row) => (
      row.pickType === 'RACKED' || /\bADAPTER\b/.test(normalizePickType(row.typeRaw))
    )).map((row) => ({
      ...row,
      title: String(skuMap.get(row.sku)?.title || '').trim(),
      hiddenByShowPick: Boolean(skuMap.get(row.sku)?.hideOwnPickRow),
    }));
    if (item.bundleExtras && !lineCounts.size && !builderItems.length) continue;
    const lineMeta = classifyComponent(skuMap, sku);
    const sheetRow = skuMap.get(sku);
    const ownPickRow = item.bundleExtras ? null : {
      sku,
      quantity,
      location: lineMeta.location,
      pickType: lineMeta.type || 'UNKNOWN',
      type: lineMeta.type || 'UNKNOWN',
      typeRaw: lineMeta.typeRaw || '',
      note: lineMeta.note || '',
      rsq: lineMeta.rsq || 0,
      rework: lineMeta.rework || '',
      cage: lineMeta.cage || '',
      requiresCage: /^(?:yes|true)$/i.test(String(lineMeta.cage || '').trim()),
      skipFdmLookahead: lineMeta.skipFdmLookahead === true,
      secondaryLocation: lineMeta.secondaryLocation || '',
      classification: lineMeta.classification,
      hiddenByShowPick: Boolean(sheetRow?.hideOwnPickRow),
    };
    const bundleGroupId = normalizeBundleGroupId(item.bundleGroup?.id);
    const bundleGroupTitle = String(item.bundleGroup?.title || '').trim();
    const bundleGroupQuantity = Number(item.bundleGroup?.quantity) || null;
    const sortGroupKey = bundleGroupId ? `bundle:${bundleGroupId}` : `single:${lineIndex}`;
    const lineTypeRank = getTypeSortRank(lineMeta.type || 'UNKNOWN');

    lineSummaries.push({
      orderLineId: String(item.id || '').trim(),
      variantId: String(item.variantId || '').trim(),
      isHypArReceiver: !item.bundleExtras && !item.hypGripSource && isHypArLineItem(item),
      selectedGrip: item.selectedGrip,
      hypGripSource: item.hypGripSource || null,
      title: item.title,
      variantTitle: item.variantTitle,
      sku,
      originalSku: normalizeSku(item.sku),
      skuFallbackUsed: fallbackUsed,
      quantity,
      lineType: lineMeta.type || 'UNKNOWN',
      ownPickRow,
      builderItems,
      bundleExtras: item.bundleExtras,
      bundleGroupId,
      bundleGroupTitle,
      bundleGroupQuantity,
      sortGroupKey,
      lineTypeRank,
      sourceIndex: lineIndex,
      mustPick: grouped.mustPick,
      deskItems: grouped.deskItems,
      reviewItems: grouped.reviewItems,
    });

    if (item.bundleExtras) continue;
    if (!groupMeta.has(sortGroupKey)) {
      groupMeta.set(sortGroupKey, {
        typeRank: lineTypeRank,
        sku,
        sourceIndex: lineIndex,
      });
    } else {
      const current = groupMeta.get(sortGroupKey);
      current.typeRank = Math.min(current.typeRank, lineTypeRank);
      if (sku.localeCompare(current.sku) < 0) {
        current.sku = sku;
      }
      current.sourceIndex = Math.min(current.sourceIndex, lineIndex);
    }
  }

  lineSummaries.sort((a, b) => {
    const aGroup = groupMeta.get(a.sortGroupKey);
    const bGroup = groupMeta.get(b.sortGroupKey);

    const typeRankDiff = aGroup.typeRank - bGroup.typeRank;
    if (typeRankDiff !== 0) return typeRankDiff;

    const groupSkuDiff = aGroup.sku.localeCompare(bGroup.sku);
    if (groupSkuDiff !== 0) return groupSkuDiff;

    const groupIndexDiff = aGroup.sourceIndex - bGroup.sourceIndex;
    if (groupIndexDiff !== 0) return groupIndexDiff;

    if (a.bundleExtras !== b.bundleExtras) return a.bundleExtras ? 1 : -1;

    const inGroupTypeDiff = a.lineTypeRank - b.lineTypeRank;
    if (inGroupTypeDiff !== 0) return inGroupTypeDiff;

    const inGroupSkuDiff = a.sku.localeCompare(b.sku);
    if (inGroupSkuDiff !== 0) return inGroupSkuDiff;

    return a.sourceIndex - b.sourceIndex;
  });

  const cleanLineSummaries = lineSummaries.map((line) => ({
    orderLineId: line.orderLineId,
    variantId: line.variantId,
    isHypArReceiver: line.isHypArReceiver,
    selectedGrip: line.selectedGrip,
    hypGripSource: line.hypGripSource,
    title: line.title,
    variantTitle: line.variantTitle,
    sku: line.sku,
    originalSku: line.originalSku,
    skuFallbackUsed: line.skuFallbackUsed,
    quantity: line.quantity,
    pickType: line.lineType,
    lineType: line.lineType,
    ownPickRow: line.ownPickRow,
    builderItems: line.builderItems,
    ...(line.bundleExtras ? { bundleExtras: true } : {}),
    bundleGroupId: line.bundleGroupId,
    bundleGroupTitle: line.bundleGroupTitle,
    bundleGroupQuantity: line.bundleGroupQuantity,
    mustPick: line.mustPick,
    deskItems: line.deskItems,
    reviewItems: line.reviewItems,
  }));

  const totals = mapCountsToDisplayRows({ skuMap, counts: totalCounts });

  return {
    lineItems: cleanLineSummaries,
    totals,
    partSkus: [...partSkus],
  };
}

function buildPutAwaySkuLookup({ skuMap, sku }) {
  const normalizedSku = normalizeSku(sku);
  if (!normalizedSku) return null;

  const row = skuMap.get(normalizedSku);
  if (!row) return null;

  const meta = classifyComponent(skuMap, normalizedSku);
  const serializeComponent = (component) => {
    const normalizedComponentSku = normalizeSku(component.sku);
    const componentRow = skuMap.get(normalizedComponentSku);
    const componentMeta = classifyComponent(skuMap, normalizedComponentSku);

    return {
      sku: normalizedComponentSku,
      found: Boolean(componentRow),
      pickType: componentRow?.pickType || componentMeta.type || 'UNKNOWN',
      type: componentRow?.type || '',
      title: componentRow?.title || '',
      location: componentRow?.location || componentMeta.location || '',
      secondaryLocation: componentRow?.secondaryLocation || '',
      requiresCage: /^(?:yes|true)$/i.test(String(componentRow?.cage || '').trim()),
      skipFdmLookahead: componentRow?.skipFdmLookahead === true,
      rsq: componentRow?.rsq || 0,
      note: component.note || '',
      classification: componentMeta.classification,
      componentCount: Array.isArray(componentRow?.components) ? componentRow.components.length : 0,
    };
  };
  const collectVisibleComponents = (component, stackSet = new Set()) => {
    const normalizedComponentSku = normalizeSku(component.sku);
    if (!normalizedComponentSku) return [];

    const componentRow = skuMap.get(normalizedComponentSku);
    const childComponents = getSheetComponentItems(componentRow);

    if (!componentRow?.hideOwnPickRow || childComponents.length === 0 || stackSet.has(normalizedComponentSku)) {
      return [serializeComponent(component)];
    }

    stackSet.add(normalizedComponentSku);
    const visibleComponents = childComponents.flatMap((child) =>
      collectVisibleComponents(child, stackSet)
    );
    stackSet.delete(normalizedComponentSku);

    return visibleComponents.length ? visibleComponents : [serializeComponent(component)];
  };

  return {
    sku: normalizedSku,
    pickType: row.pickType || meta.type || 'UNKNOWN',
    type: row.type || '',
    title: row.title || '',
    location: row.location || meta.location || '',
    secondaryLocation: row.secondaryLocation || '',
    requiresCage: /^(?:yes|true)$/i.test(String(row.cage || '').trim()),
    skipFdmLookahead: row.skipFdmLookahead === true,
    rsq: row.rsq || 0,
    note: row.note || meta.note || '',
    classification: meta.classification,
    hideOwnPickRow: Boolean(row.hideOwnPickRow),
    components: getSheetComponentItems(row).flatMap((component) => collectVisibleComponents(component)),
  };
}

function countPartExplorerDescendants({ skuMap, sku, seen = new Set() }) {
  const normalizedSku = normalizeSku(sku);
  if (!normalizedSku || seen.has(normalizedSku)) return 0;

  seen.add(normalizedSku);
  const row = skuMap.get(normalizedSku);
  const components = (Array.isArray(row?.components) ? row.components : [])
    .map(normalizeSku)
    .filter(Boolean);

  return components.reduce((count, componentSku) => {
    if (seen.has(componentSku)) return count;
    return count + 1 + countPartExplorerDescendants({
      skuMap,
      sku: componentSku,
      seen,
    });
  }, 0);
}

function buildPartExplorerCatalogFromSheet({ skuMap }) {
  if (!(skuMap instanceof Map)) return [];

  return Array.from(skuMap.values())
    .map((row) => {
      const sku = normalizeSku(row?.sku);
      const components = (Array.isArray(row?.components) ? row.components : [])
        .map(normalizeSku)
        .filter(Boolean);
      const pickType = String(row?.pickType || '').trim().toUpperCase();
      const type = String(row?.type || '').trim().toUpperCase();

      return {
        sku,
        title: String(row?.title || '').trim(),
        type,
        typeRaw: type || pickType || 'UNKNOWN',
        pickType,
        location: String(row?.location || '').trim(),
        secondaryLocation: String(row?.secondaryLocation || '').trim(),
        requiresCage: /^(?:yes|true)$/i.test(String(row?.cage || '').trim()),
        skipFdmLookahead: row?.skipFdmLookahead === true,
        note: String(row?.note || '').trim(),
        rsq: Math.max(0, Math.floor(Number(row?.rsq) || 0)),
        hideOwnPickRow: Boolean(row?.hideOwnPickRow),
        componentCount: components.length,
        eligibleComponentCount: countPartExplorerDescendants({ skuMap, sku }),
      };
    })
    .filter((item) => item.sku)
    .sort((left, right) => {
      const typeDiff = String(left.typeRaw || '').localeCompare(String(right.typeRaw || ''));
      if (typeDiff !== 0) return typeDiff;
      return String(left.sku || '').localeCompare(String(right.sku || ''));
    });
}

module.exports = {
  getPickListSheetConfig: () => ({ sheetId: process.env.PICKLIST_SHEET_ID || DEFAULT_SHEET_ID,
    sheetName: process.env.PICKLIST_SHEET_NAME || DEFAULT_SHEET_NAME, gid: process.env.PICKLIST_SHEET_GID || DEFAULT_GID }),
  invalidatePickListSheetCache: () => { cacheExpiresAt = 0; forceNextSheetFetch = true; sheetInvalidationVersion++; },
  fetchPickListSheet,
  buildPickListForOrder,
  buildPutAwaySkuLookup,
  buildPartExplorerCatalogFromSheet,
  normalizeSku,
  normalizePickType,
  getNoteQuantityMultiplier,
  getWaitingPartsTypeGroup,
};
