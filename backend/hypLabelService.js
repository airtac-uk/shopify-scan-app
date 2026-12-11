const { isHypArLineItem } = require('./hypArProductionService');
const { buildStructuredBagLabelsPdf } = require('./bagLabelService');
const { printBagLabelsPdf } = require('./printNodeService');

const text = (value) => String(value || '').trim();

function buildHypLabel({ orderNumber, orderId, sku, variantTitle, variant, quantity = 1 } = {}) {
  const colourOption = (variant?.selectedOptions || []).find((option) => /^(colou?r|finish)$/i.test(text(option.name)));
  const variantColour = /^default(?: title)?$/i.test(text(variantTitle)) ? '' : text(variantTitle).replace(/^colou?r\s*:\s*/i, '');
  const colour = text(colourOption?.value) || variantColour || 'Colour unspecified';
  const order = text(orderNumber || orderId);
  const labelSku = text(sku);
  if (!order || !labelSku) throw new Error('Missing order number or SKU for HYP label.');
  return { orderNumber: order, colour, sku: labelSku, quantity, lines: [order, colour, labelSku] };
}

function buildHypOrderLabels(order = {}) {
  if (order.lineItems?.pageInfo?.hasNextPage) throw new Error('This order has too many line items to print all HYP labels safely.');
  return (order.lineItems?.edges || []).flatMap(({ node = {} }) => {
    const item = { ...node, productId: node.product?.id || node.variant?.product?.id };
    const quantity = Number(node.currentQuantity ?? node.quantity ?? 0);
    if (!isHypArLineItem(item) || quantity <= 0) return [];
    return [buildHypLabel({ ...item, orderNumber: order.name, quantity })];
  });
}

async function printHypLabels(labels, { printPdf = printBagLabelsPdf } = {}) {
  if (!labels.length) return { printStatus: 'not_required', labelCount: 0 };
  const pdf = buildStructuredBagLabelsPdf(labels);
  const orders = [...new Set(labels.map((label) => label.orderNumber))].join(', ');
  const result = await printPdf({ orderNumber: orders, pdfBuffer: pdf.pdfBuffer, labelTitle: 'HYP labels' });
  return { ...result, labelCount: pdf.labelCount, pageSize: pdf.pageSize };
}

module.exports = { buildHypLabel, buildHypOrderLabels, printHypLabels };
