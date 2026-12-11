const DEFAULT_LABEL_WIDTH_MM = 54;
const DEFAULT_LABEL_HEIGHT_MM = 25;
const POINTS_PER_MM = 72 / 25.4;
const PAGE_MARGIN = 7;
const MAX_LABELS_PER_JOB = 200;

function parsePositiveDimension(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function getBagLabelPageSize() {
  const widthMm = parsePositiveDimension(process.env.BAG_LABEL_WIDTH_MM, DEFAULT_LABEL_WIDTH_MM);
  const heightMm = parsePositiveDimension(process.env.BAG_LABEL_HEIGHT_MM, DEFAULT_LABEL_HEIGHT_MM);
  return {
    widthMm,
    heightMm,
    width: widthMm * POINTS_PER_MM,
    height: heightMm * POINTS_PER_MM,
    margin: PAGE_MARGIN,
  };
}

function parseBooleanEnv(value, defaultValue = false) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) return defaultValue;
  return ['1', 'true', 'yes', 'on'].includes(normalized);
}

function shouldRotateLabelText(pageSize) {
  const explicitValue = String(process.env.BAG_LABEL_ROTATE_TEXT ?? '').trim();
  if (explicitValue) {
    return parseBooleanEnv(explicitValue);
  }

  return pageSize.height > pageSize.width;
}

function normalizeLabelQuantity(value) {
  const quantity = Math.floor(Number(value));
  if (!Number.isFinite(quantity) || quantity <= 0) return 0;
  return Math.min(quantity, MAX_LABELS_PER_JOB);
}

function sanitizeLabelText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s*[\([{][^\])}]*[\])}]\s*/g, ' ')
    .replace(/(?:[-\u2013\u2014]\s*)?2026\s+edition(?:\s*[-\u2013\u2014])?/gi, ' ')
    .replace(/\bspare\b/gi, ' ')
    .replace(/\bx\s*[- ]?\s*t1p\b/gi, ' ')
    .replace(/\btokyo\s*[- ]?\s*marui\b/gi, 'TM')
    .replace(/\bair\s*[- ]?\s*tac\b/gi, ' ')
    .replace(/\bplug\s*(?:and|&|\+)?\s*play\b/gi, ' ')
    .replace(/\binjection\s*[- ]?\s*mou?lded\b/gi, ' ')
    .replace(/(?:^\s*-\s*)|(?:\s*-\s*$)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isDefaultVariantTitle(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return !normalized || normalized === 'default' || normalized === 'default title';
}

function getFirstVariantTitle(value) {
  const raw = String(value || '').trim();
  if (isDefaultVariantTitle(raw)) return '';

  const parts = raw
    .split(/\s*(?:\/|\|)\s*|\s+[-\u2013\u2014]\s+/)
    .map((part) => sanitizeLabelText(part))
    .filter((part) => part && !isDefaultVariantTitle(part));

  return parts[0] || '';
}

function labelTextContainsVariant(text, variant) {
  const normalizedText = sanitizeLabelText(text).toUpperCase();
  const normalizedVariant = sanitizeLabelText(variant).toUpperCase();
  if (!normalizedText || !normalizedVariant) return false;
  if (normalizedText === normalizedVariant) return true;

  const paddedText = ` ${normalizedText} `;
  return paddedText.includes(` ${normalizedVariant} `)
    || normalizedText.endsWith(`- ${normalizedVariant}`);
}

function buildLabelText(label) {
  const baseText = sanitizeLabelText(label?.text || label?.title || label?.label);
  const variant = getFirstVariantTitle(label?.variantTitle || label?.variant || label?.option1);
  if (!baseText) return variant;
  if (!variant || labelTextContainsVariant(baseText, variant)) return baseText;
  return sanitizeLabelText(`${baseText} - ${variant}`);
}

function normalizeBagLabelRows(labels = []) {
  const rows = [];
  let totalQuantity = 0;

  (labels || []).forEach((label) => {
    const text = buildLabelText(label);
    const quantity = normalizeLabelQuantity(label?.quantity);
    if (!text || quantity <= 0) return;
    if (totalQuantity >= MAX_LABELS_PER_JOB) return;

    const allowedQuantity = Math.min(quantity, MAX_LABELS_PER_JOB - totalQuantity);
    rows.push({ text, quantity: allowedQuantity });
    totalQuantity += allowedQuantity;
  });

  return rows;
}

function estimateTextWidth(text, fontSize) {
  return String(text || '').length * fontSize * 0.54;
}

function wrapText(text, fontSize, maxWidth) {
  const words = sanitizeLabelText(text).split(' ').filter(Boolean);
  const lines = [];
  let current = '';

  words.forEach((word) => {
    const next = current ? `${current} ${word}` : word;
    if (estimateTextWidth(next, fontSize) <= maxWidth || !current) {
      current = next;
      return;
    }
    lines.push(current);
    current = word;
  });

  if (current) lines.push(current);
  return lines;
}

function trimLineToWidth(text, fontSize, maxWidth) {
  let value = sanitizeLabelText(text);
  if (estimateTextWidth(value, fontSize) <= maxWidth) return value;
  while (value.length > 3 && estimateTextWidth(`${value}...`, fontSize) > maxWidth) {
    value = value.slice(0, -1).trim();
  }
  return `${value}...`;
}

function typesetLabel(text, pageSize) {
  const maxWidth = pageSize.width - (pageSize.margin * 2);
  for (let fontSize = 14; fontSize >= 8; fontSize -= 0.5) {
    const lines = wrapText(text, fontSize, maxWidth);
    if (lines.length <= 3 && lines.every((line) => estimateTextWidth(line, fontSize) <= maxWidth)) {
      return { fontSize, lines };
    }
  }

  const fontSize = 8;
  const lines = wrapText(text, fontSize, maxWidth);
  if (lines.length <= 3) {
    return { fontSize, lines };
  }

  const firstLines = lines.slice(0, 2);
  const remaining = lines.slice(2).join(' ');
  return {
    fontSize,
    lines: [
      ...firstLines,
      trimLineToWidth(remaining, fontSize, maxWidth),
    ],
  };
}

function escapePdfText(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function buildLabelContentStream(text, pageSize) {
  const rotateText = shouldRotateLabelText(pageSize);
  const layoutSize = rotateText
    ? {
        ...pageSize,
        width: pageSize.height,
        height: pageSize.width,
      }
    : pageSize;
  const { fontSize, lines } = typesetLabel(text, layoutSize);
  const lineHeight = fontSize * 1.18;
  const totalHeight = lines.length * lineHeight;
  const firstBaseline = (layoutSize.height / 2) + (totalHeight / 2) - fontSize;
  const maxWidth = layoutSize.width - (layoutSize.margin * 2);

  const content = [
    'q',
    '1 1 1 rg',
    `0 0 ${pageSize.width.toFixed(2)} ${pageSize.height.toFixed(2)} re f`,
    '0 0 0 rg',
  ];

  if (rotateText) {
    content.push(`0 1 -1 0 ${pageSize.width.toFixed(2)} 0 cm`);
  }

  content.push('BT', `/F1 ${fontSize.toFixed(2)} Tf`);

  lines.forEach((line, index) => {
    const safeLine = trimLineToWidth(line, fontSize, maxWidth);
    const x = Math.max(layoutSize.margin, (layoutSize.width - estimateTextWidth(safeLine, fontSize)) / 2);
    const y = firstBaseline - (index * lineHeight);
    content.push(`1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${escapePdfText(safeLine)}) Tj`);
  });

  content.push('ET', 'Q');
  return content.join('\n');
}

function makeStreamObject(stream) {
  const length = Buffer.byteLength(stream, 'binary');
  return `<< /Length ${length} >>\nstream\n${stream}\nendstream`;
}

function buildPdf(objects) {
  let pdf = '%PDF-1.4\n';
  const offsets = [0];

  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, 'binary'));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });

  const xrefOffset = Buffer.byteLength(pdf, 'binary');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let index = 1; index <= objects.length; index += 1) {
    pdf += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
  pdf += `startxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, 'binary');
}

function buildBagLabelsPdf(labels = []) {
  const rows = normalizeBagLabelRows(labels);
  if (!rows.length) {
    throw new Error('No bag labels to print.');
  }

  const pages = [];
  rows.forEach((row) => {
    for (let index = 0; index < row.quantity; index += 1) {
      pages.push(row.text);
    }
  });

  return buildLabelPagesPdf(pages, buildLabelContentStream, rows);
}

// Structured labels share the bag label stock and rotation without applying the
// product-name cleanup rules to identifiers, SKUs or colours.
function buildStructuredBagLabelsPdf(labels = []) {
  const pages = [];
  for (const label of labels) {
    const quantity = Number(label.quantity ?? 1);
    if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error('Invalid label quantity.');
    if (pages.length + quantity > MAX_LABELS_PER_JOB) {
      throw new Error(`Print at most ${MAX_LABELS_PER_JOB} HYP labels at a time.`);
    }
    const lines = (label.lines || []).map((line) => String(line || '')
      .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\x20-\x7E]/g, '').trim());
    if (lines.length !== 3 || lines.some((line) => !line)) throw new Error('HYP labels require an order number, colour and SKU.');
    for (let index = 0; index < quantity; index += 1) pages.push(lines);
  }
  if (!pages.length) throw new Error('No HYP labels to print.');
  return buildLabelPagesPdf(pages, buildStructuredLabelContentStream, labels);
}

function buildStructuredLabelContentStream(lines, pageSize) {
  const rotated = shouldRotateLabelText(pageSize);
  const width = rotated ? pageSize.height : pageSize.width;
  const height = rotated ? pageSize.width : pageSize.height;
  const maxWidth = width - pageSize.margin * 2;
  // Helvetica Bold character widths in 1/1000 em, covering printable ASCII.
  const widths = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];
  const commands = ['q', '1 1 1 rg', `0 0 ${pageSize.width.toFixed(2)} ${pageSize.height.toFixed(2)} re f`, '0 0 0 rg'];
  if (rotated) commands.push(`0 1 -1 0 ${pageSize.width.toFixed(2)} 0 cm`);
  lines.forEach((line, index) => {
    const emWidth = Array.from(line).reduce((sum, char) => sum + widths[char.charCodeAt(0) - 32], 0) / 1000;
    const size = Math.min([18, 14, 12][index], maxWidth / emWidth, (height - pageSize.margin * 2) / 3.6);
    const x = (width - emWidth * size) / 2;
    const y = height - pageSize.margin - (index + 0.8) * ((height - pageSize.margin * 2) / 3);
    commands.push(`BT /F1 ${size.toFixed(3)} Tf 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${escapePdfText(line)}) Tj ET`);
  });
  commands.push('Q');
  return commands.join('\n');
}

function buildLabelPagesPdf(pages, renderContent, rows) {
  const pageSize = getBagLabelPageSize();
  const objects = [];
  const rotatedText = shouldRotateLabelText(pageSize);
  objects[0] = '';
  objects[1] = '';
  objects[2] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>';

  const pageObjectIds = [];
  pages.forEach((labelText) => {
    const contentObjectId = objects.length + 1;
    objects.push(makeStreamObject(renderContent(labelText, pageSize)));
    const pageObjectId = objects.length + 1;
    pageObjectIds.push(pageObjectId);
    objects.push([
      '<< /Type /Page',
      '/Parent 2 0 R',
      `/MediaBox [0 0 ${pageSize.width.toFixed(2)} ${pageSize.height.toFixed(2)}]`,
      `/CropBox [0 0 ${pageSize.width.toFixed(2)} ${pageSize.height.toFixed(2)}]`,
      '/Resources << /Font << /F1 3 0 R >> >>',
      `/Contents ${contentObjectId} 0 R`,
      '>>',
    ].join(' '));
  });

  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjectIds.length} >>`;

  return {
    pdfBuffer: buildPdf(objects),
    labels: rows,
    labelCount: pages.length,
    pageSize: {
      widthMm: pageSize.widthMm,
      heightMm: pageSize.heightMm,
    },
    rotatedText,
  };
}

module.exports = {
  buildBagLabelsPdf,
  buildStructuredBagLabelsPdf,
  getBagLabelPageSize,
  normalizeBagLabelRows,
};
