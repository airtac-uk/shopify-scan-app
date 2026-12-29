require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const path = require('path');

const { initShopify } = require('./shopifyClient');
const sessionsStore = require('./sessionsStore');

console.log('Starting backend bootstrap...');
const app = express();

// Initialize Shopify
initShopify();
const routes = require('./routes');
const maintenanceRoutes = require('./maintenanceRoutes');

// Middleware
app.use(cookieParser());
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = Buffer.from(buf);
  },
}));

const protectedEmployeePages = new Set([
  '/scan.html',
  '/scan_usb.html',
  '/scan_photo.html',
  '/pick_list.html',
  '/dashboard.html',
  '/order_flow.html',
  '/putting_away.html',
  '/awaiting_parts.html',
  '/maintenance.html',
  '/hyp_ar_production.html',
  '/print_queue.html',
  '/fdm_print_queue.html',
  '/fdm_printers.html',
  '/fdm_printer_setup.html',
  '/print_config.html',
  '/print_build.html',
]);

function isAuthenticatedPageRequest(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  return protectedEmployeePages.has(String(req.path || '').toLowerCase());
}

function buildLoginRedirect(req) {
  const returnTo = req.originalUrl && req.originalUrl.startsWith('/')
    ? req.originalUrl
    : '/pick_list.html';
  return `/?returnTo=${encodeURIComponent(returnTo)}`;
}

function getSafeRootReturnTo(value) {
  const raw = String(value || '').trim();
  if (!raw || raw === '/' || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/auth')) {
    return '/pick_list.html';
  }
  return raw;
}

app.use((req, res, next) => {
  if (!isAuthenticatedPageRequest(req)) {
    next();
    return;
  }

  const shop = String(req.cookies?.shop || '').trim();
  if (!shop || !sessionsStore.get(shop)) {
    res.redirect(buildLoginRedirect(req));
    return;
  }

  next();
});

app.get('/', (req, res) => {
  const shop = String(req.cookies?.shop || '').trim();
  if (shop && sessionsStore.get(shop)) {
    res.redirect(getSafeRootReturnTo(req.query?.returnTo));
    return;
  }

  res.sendFile(path.join(__dirname, '..', 'frontend/public', 'index.html'));
});

app.use(express.static(path.join(__dirname, '..', 'frontend/public')));

// Use routes
app.use(routes); // <-- correct
app.use(maintenanceRoutes);

// Fallback: serve index.html for frontend
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'frontend/public', 'index.html'));
});

function clearPrintedPrototypes() {
  try {
    const removed = sessionsStore.removeExpiredPrintedPrototypes();
    if (removed) console.log(`Removed ${removed} printed prototype(s) after 48 hours.`);
  } catch (err) {
    console.error('Could not clear printed prototypes. Retrying in one minute.', err);
  }
}

// Start server
const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`Server running on ${port}`);
  clearPrintedPrototypes();
  setInterval(clearPrintedPrototypes, 60_000).unref();
  routes.startFdmLookahead();
  routes.startFuseTracking();
});
