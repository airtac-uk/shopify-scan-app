let printConfigLoading = false;
let orientationLoading = false;
let orientationSku = '';
let orientationDriveFile = null;
let orientationSavedRecord = null;
let orientationCurrentEuler = null;
let orientationRenderer = null;
let orientationScene = null;
let orientationCamera = null;
let orientationControls = null;
let orientationMesh = null;
let orientationHighlight = null;
let orientationLibraryPromise = null;
let orientationAnimationFrameId = 0;
let orientationResizeListener = null;
let orientationWalkthroughActive = false;
let urgentOrientationRequirements = [];
let urgentOrientationsLoaded = false;
const walkthroughSavedSkus = new Set();

function orientationUsesFormPose() {
  return /\.form$/i.test(orientationDriveFile?.name || '');
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeHtmlAttribute(value) {
  return escapeHtml(value);
}

function setConfigStatus(message, type = 'info') {
  const el = document.getElementById('printSettingsMessage');
  if (!el) return;
  el.textContent = message || '';
  el.dataset.type = type;
}

function setConfigLoading(isLoading) {
  printConfigLoading = Boolean(isLoading);
  const spinner = document.getElementById('printSettingsSpinner');
  const button = document.querySelector('#printSettingsForm button');

  if (spinner) spinner.style.display = printConfigLoading ? 'inline-block' : 'none';
  if (button) button.disabled = printConfigLoading;
}

function setOrientationLoading(isLoading) {
  orientationLoading = Boolean(isLoading);
  const lookupButton = document.querySelector('#printOrientationLookupForm button');
  const saveButton = document.getElementById('printOrientationSaveBtn');

  if (lookupButton) lookupButton.disabled = orientationLoading;
  if (saveButton) saveButton.disabled = orientationLoading || orientationUsesFormPose() || !orientationCurrentEuler;
  const input = document.getElementById('printOrientationSku');
  const reset = document.getElementById('printOrientationResetBtn');
  const canvas = document.getElementById('printOrientationCanvas');
  const savedList = document.getElementById('printOrientationSavedList');
  if (input) input.disabled = orientationLoading;
  if (savedList) savedList.inert = orientationLoading;
  if (reset) reset.disabled = orientationLoading || !orientationMesh || orientationUsesFormPose();
  if (canvas) canvas.style.pointerEvents = orientationLoading ? 'none' : '';
  renderOrientationWalkthrough();
}

// Saving and refreshing also lock the controls, but only a model load covers the viewer.
function setOrientationPreviewLoading(stage = '') {
  const overlay = document.getElementById('printOrientationLoading');
  const text = document.getElementById('printOrientationLoadingText');
  const file = document.getElementById('printOrientationLoadingFile');
  const canvas = document.getElementById('printOrientationCanvas');
  if (canvas) canvas.ariaBusy = String(Boolean(stage));
  if (overlay) overlay.hidden = !stage;
  if (text) text.textContent = stage;
  if (file) file.textContent = stage ? orientationDriveFile?.name || urgentOrientationLabel({ sku: orientationSku }) : '';
}

function setOrientationViewerStatus(message, type = 'info') {
  const el = document.getElementById('printOrientationViewerStatus');
  if (!el) return;
  el.textContent = message || '';
  el.dataset.type = type;
}

function patchWebGlPrecisionFormat(context) {
  if (!context || typeof context.getShaderPrecisionFormat !== 'function') return context;

  const originalGetShaderPrecisionFormat = context.getShaderPrecisionFormat.bind(context);
  const patchedGetShaderPrecisionFormat = (shaderType, precisionType) => (
    originalGetShaderPrecisionFormat(shaderType, precisionType) || {
      rangeMin: 127,
      rangeMax: 127,
      precision: 23,
    }
  );
  try {
    context.getShaderPrecisionFormat = patchedGetShaderPrecisionFormat;
    if (!context.getShaderPrecisionFormat(context.VERTEX_SHADER, context.HIGH_FLOAT)) {
      Object.defineProperty(context, 'getShaderPrecisionFormat', {
        value: patchedGetShaderPrecisionFormat,
      });
    }
  } catch (err) {
    return context;
  }

  return context;
}

function createSafeWebGlRenderer(THREE, canvas, options = {}) {
  const contextAttributes = {
    antialias: Boolean(options.antialias),
    alpha: Boolean(options.alpha),
    powerPreference: options.powerPreference || 'high-performance',
  };
  const context = patchWebGlPrecisionFormat(
    canvas.getContext('webgl2', contextAttributes)
      || canvas.getContext('webgl', contextAttributes)
      || canvas.getContext('experimental-webgl', contextAttributes)
  );
  if (!context) {
    throw new Error('WebGL is not available in this browser.');
  }

  return new THREE.WebGLRenderer({
    ...options,
    canvas,
    context,
    precision: options.precision || 'mediump',
  });
}

async function readJsonResponse(response, fallbackMessage) {
  let data = null;
  try {
    data = await response.json();
  } catch (err) {
    data = null;
  }

  if (!response.ok || !data?.success) {
    const error = new Error(data?.error || fallbackMessage);
    error.data = data;
    error.status = response.status;
    throw error;
  }

  return data;
}

function renderPrintSettings(settings) {
  const folderInput = document.getElementById('printDriveFolder');
  const extensionInput = document.getElementById('printStlExtensions');
  const status = document.getElementById('printSettingsStatus');
  const folderIds = Array.isArray(settings?.driveFolderIds) ? settings.driveFolderIds : [];

  if (folderInput) folderInput.value = folderIds.join(', ');
  if (extensionInput) extensionInput.value = settings?.stlExtensions || 'form,stl,3mf';
  if (status) {
    status.textContent = folderIds.length > 0
      ? `${folderIds.length} Drive ${folderIds.length === 1 ? 'folder' : 'folders'} saved.`
      : 'No STL folder saved yet.';
  }
}

function renderOrientationMeta(status = '') {
  const meta = document.getElementById('printOrientationMeta');
  if (!meta) return;

  if (!orientationSku) {
    meta.textContent = 'No model loaded.';
    return;
  }

  const fileLabel = orientationDriveFile?.name || 'No Drive file found';
  const savedLabel = orientationSavedRecord
    ? `Saved ${orientationSavedRecord.updatedAt ? new Date(orientationSavedRecord.updatedAt).toLocaleString('en-GB') : ''}`
    : 'No saved orientation';
  const statusLabel = orientationUsesFormPose()
    ? 'Uses the orientation saved inside the FORM file. No separate orientation is required.'
    : status === 'stale'
    ? 'Saved orientation is stale because the Drive file changed.'
    : (status === 'current' ? 'Saved orientation matches the current Drive file.' : savedLabel);

  const label = orientationSku.startsWith('DRIVEFILE:') ? 'Custom file' : orientationSku;
  meta.textContent = `${label} - ${fileLabel}. ${statusLabel}`;
}

function renderSavedOrientations(orientations = []) {
  const container = document.getElementById('printOrientationSavedList');
  if (!container) return;

  if (!orientations.length) {
    container.innerHTML = '<p class="print-queue-empty">No saved orientations yet.</p>';
    return;
  }

  container.innerHTML = `
    <div class="print-orientation-list__head">Saved Orientations</div>
    ${orientations.slice(0, 12).map((item) => `
      <button
        type="button"
        class="print-orientation-saved"
        data-orientation-sku="${escapeHtmlAttribute(item.sku)}"
      >
        <span>${escapeHtml(item.sku.startsWith('DRIVEFILE:') ? 'Custom file' : item.sku)}</span>
        <small>${escapeHtml(item.driveFileName || 'Drive file')}</small>
      </button>
    `).join('')}
  `;
}

async function loadSavedOrientations() {
  try {
    const response = await fetch('/api/print-queue/orientations', {
      headers: { Accept: 'application/json' },
    });
    const data = await readJsonResponse(response, 'Failed to load saved orientations');
    renderSavedOrientations(Array.isArray(data.orientations) ? data.orientations : []);
  } catch (err) {
    renderSavedOrientations([]);
  }
}

async function loadOrientationLibraries() {
  if (!orientationLibraryPromise) {
    orientationLibraryPromise = Promise.all([
      import('three'),
      import('three/addons/loaders/STLLoader.js'),
      import('three/addons/controls/OrbitControls.js'),
      import('three/addons/loaders/3MFLoader.js'),
    ]).then(([THREE, stlModule, controlsModule, threeMfModule]) => ({
      THREE,
      STLLoader: stlModule.STLLoader,
      OrbitControls: controlsModule.OrbitControls,
      ThreeMFLoader: threeMfModule.ThreeMFLoader,
    }));
  }

  return orientationLibraryPromise;
}

function disposeOrientationViewer() {
  if (orientationResizeListener) {
    window.removeEventListener('resize', orientationResizeListener);
    orientationResizeListener = null;
  }
  if (orientationAnimationFrameId) {
    window.cancelAnimationFrame(orientationAnimationFrameId);
    orientationAnimationFrameId = 0;
  }
  if (orientationControls) orientationControls.dispose();
  if (orientationMesh?.geometry) orientationMesh.geometry.dispose();
  if (orientationMesh?.material) orientationMesh.material.dispose();
  if (orientationHighlight?.geometry) orientationHighlight.geometry.dispose();
  if (orientationHighlight?.material) orientationHighlight.material.dispose();
  if (orientationRenderer) {
    orientationRenderer.dispose();
  }

  orientationRenderer = null;
  orientationScene = null;
  orientationCamera = null;
  orientationControls = null;
  orientationMesh = null;
  orientationHighlight = null;
}

function applyOrientationEuler(euler) {
  if (!orientationMesh || !euler) return;
  orientationMesh.rotation.set(Number(euler.x || 0), Number(euler.y || 0), Number(euler.z || 0), 'XYZ');
  orientationCurrentEuler = {
    x: orientationMesh.rotation.x,
    y: orientationMesh.rotation.y,
    z: orientationMesh.rotation.z,
  };
}

function clearOrientationHighlight() {
  if (!orientationHighlight || !orientationScene) return;
  orientationScene.remove(orientationHighlight);
  orientationHighlight.geometry.dispose();
  orientationHighlight.material.dispose();
  orientationHighlight = null;
}

function selectOrientationFace(intersection, libs) {
  if (orientationUsesFormPose()) return;
  const { THREE } = libs;
  if (!intersection?.face || !orientationMesh) return;

  const normal = intersection.face.normal.clone().normalize();
  const down = new THREE.Vector3(0, 0, -1);
  const quaternion = new THREE.Quaternion().setFromUnitVectors(normal, down);
  orientationMesh.quaternion.copy(quaternion);
  orientationMesh.updateMatrixWorld(true);
  orientationCurrentEuler = {
    x: orientationMesh.rotation.x,
    y: orientationMesh.rotation.y,
    z: orientationMesh.rotation.z,
  };

  clearOrientationHighlight();
  const position = orientationMesh.geometry.attributes.position;
  const index = orientationMesh.geometry.index;
  const faceIndex = intersection.faceIndex || 0;
  const triangle = new THREE.BufferGeometry();
  const vertices = [];
  for (let i = 0; i < 3; i += 1) {
    const vertexIndex = index ? index.getX(faceIndex * 3 + i) : faceIndex * 3 + i;
    const vertex = new THREE.Vector3()
      .fromBufferAttribute(position, vertexIndex)
      .applyMatrix4(orientationMesh.matrixWorld);
    vertices.push(vertex.x, vertex.y, vertex.z);
  }
  triangle.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  orientationHighlight = new THREE.Mesh(
    triangle,
    new THREE.MeshBasicMaterial({
      color: 0x47d18c,
      transparent: true,
      opacity: 0.5,
      side: THREE.DoubleSide,
      depthTest: false,
    })
  );
  orientationScene.add(orientationHighlight);
  setOrientationViewerStatus('Face selected. X/Y will be locked in PreForm; Z remains free for packing.', 'success');
  setOrientationLoading(false);
}

function loadOrientationGeometry(arrayBuffer, fileName, libs) {
  if (!/\.3mf$/i.test(fileName)) return new libs.STLLoader().parse(arrayBuffer);
  const model = new libs.ThreeMFLoader().parse(arrayBuffer);
  model.updateMatrixWorld(true);
  const positions = [];
  model.traverse((child) => {
    if (!child.isMesh) return;
    const transformed = child.geometry.clone().applyMatrix4(child.matrixWorld);
    const triangles = transformed.index ? transformed.toNonIndexed() : transformed;
    positions.push(new Float32Array(triangles.getAttribute('position').array));
    if (triangles !== transformed) triangles.dispose();
    transformed.dispose();
  });
  if (!positions.length) throw new Error('The 3MF file contains no printable meshes.');
  const combined = new Float32Array(positions.reduce((sum, values) => sum + values.length, 0));
  let offset = 0;
  positions.forEach((values) => { combined.set(values, offset); offset += values.length; });
  const geometry = new libs.THREE.BufferGeometry();
  geometry.setAttribute('position', new libs.THREE.BufferAttribute(combined, 3));
  return geometry;
}

async function createOrientationViewer(arrayBuffer, savedOrientation = null, fileName = '') {
  disposeOrientationViewer();
  const libs = await loadOrientationLibraries();
  const { THREE, OrbitControls } = libs;
  const canvas = document.getElementById('printOrientationCanvas');
  if (!canvas) return;

  // Give the browser a paint before synchronous mesh parsing and WebGL setup.
  if (!document.hidden) {
    await new Promise(resolve => window.requestAnimationFrame(() => window.setTimeout(resolve, 0)));
  }
  const geometry = loadOrientationGeometry(arrayBuffer, fileName, libs);
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  geometry.center();

  orientationScene = new THREE.Scene();
  orientationScene.background = new THREE.Color(0x101820);
  orientationCamera = new THREE.PerspectiveCamera(42, 1, 0.1, 10000);
  orientationRenderer = createSafeWebGlRenderer(THREE, canvas, {
    antialias: true,
    alpha: false,
  });
  orientationRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  const material = new THREE.MeshStandardMaterial({
    color: 0xd7dde7,
    roughness: 0.56,
    metalness: 0.08,
    side: THREE.DoubleSide,
  });
  orientationMesh = new THREE.Mesh(geometry, material);
  orientationScene.add(orientationMesh);

  const radius = Math.max(geometry.boundingSphere?.radius || 1, 1);
  orientationCamera.position.set(radius * 1.4, radius * 1.1, radius * 2.7);
  orientationCamera.near = Math.max(radius / 100, 0.01);
  orientationCamera.far = radius * 20;
  orientationCamera.updateProjectionMatrix();

  orientationScene.add(new THREE.HemisphereLight(0xffffff, 0x263140, 1.8));
  const keyLight = new THREE.DirectionalLight(0xffffff, 2.3);
  keyLight.position.set(3, 5, 6);
  orientationScene.add(keyLight);
  const fillLight = new THREE.DirectionalLight(0x9fd1ff, 0.8);
  fillLight.position.set(-5, -2, 3);
  orientationScene.add(fillLight);

  orientationControls = new OrbitControls(orientationCamera, canvas);
  orientationControls.enableDamping = true;
  orientationControls.target.set(0, 0, 0);
  orientationControls.update();

  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, Math.floor(rect.width));
    const height = Math.max(1, Math.floor(rect.height));
    orientationRenderer.setSize(width, height, false);
    orientationCamera.aspect = width / height;
    orientationCamera.updateProjectionMatrix();
  };
  resize();
  orientationResizeListener = resize;
  window.addEventListener('resize', resize, { passive: true });

  let pointerStart = null;
  canvas.onpointerdown = (event) => { pointerStart = { x: event.clientX, y: event.clientY }; };
  canvas.onclick = (event) => {
    if (orientationLoading) return;
    const dragged = pointerStart && Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y) > 5;
    pointerStart = null;
    if (dragged) return;
    const rect = canvas.getBoundingClientRect();
    const pointer = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -(((event.clientY - rect.top) / rect.height) * 2 - 1)
    );
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(pointer, orientationCamera);
    const [intersection] = raycaster.intersectObject(orientationMesh, false);
    if (intersection) selectOrientationFace(intersection, libs);
  };

  if (savedOrientation) {
    applyOrientationEuler(savedOrientation);
  } else {
    orientationCurrentEuler = null;
  }

  const renderFrame = () => {
    orientationAnimationFrameId = window.requestAnimationFrame(renderFrame);
    orientationControls.update();
    orientationRenderer.render(orientationScene, orientationCamera);
  };
  renderFrame();
}

async function fetchPrintSettings() {
  setConfigLoading(true);
  setConfigStatus('Loading print settings...', 'info');

  try {
    const response = await fetch('/api/print-queue/settings', {
      headers: { Accept: 'application/json' },
    });
    const data = await readJsonResponse(response, 'Failed to load print settings');
    renderPrintSettings(data.settings || {});
    setConfigStatus('Print settings loaded.', 'success');
  } catch (err) {
    setConfigStatus(`Error: ${err.message}`, 'error');
  } finally {
    setConfigLoading(false);
  }
}

async function savePrintSettings(event) {
  event.preventDefault();
  if (printConfigLoading) return;

  const folderInput = document.getElementById('printDriveFolder');
  const extensionInput = document.getElementById('printStlExtensions');
  const driveFolderValue = String(folderInput?.value || '').trim();
  const stlExtensions = String(extensionInput?.value || 'form,stl,3mf').trim() || 'form,stl,3mf';

  setConfigLoading(true);
  setConfigStatus('Saving STL source...', 'info');

  try {
    const response = await fetch('/api/print-queue/settings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        driveFolderValue,
        stlExtensions,
      }),
    });
    const data = await readJsonResponse(response, 'Failed to save print settings');
    renderPrintSettings(data.settings || {});
    setConfigStatus('Model source saved. Exact SKU filenames are matched first; matching FORM files preserve native edits.', 'success');
  } catch (err) {
    setConfigStatus(`Error: ${err.message}`, 'error');
  } finally {
    setConfigLoading(false);
  }
}

async function loadOrientationSku(event) {
  if (event) event.preventDefault();
  if (orientationLoading) return;

  const input = document.getElementById('printOrientationSku');
  const enteredValue = String(input?.value || '').trim();
  const sku = enteredValue === input?.dataset.fileLabel
    ? input.dataset.orientationKey
    : enteredValue.toUpperCase();
  if (!sku) {
    setConfigStatus('Enter a SKU to orient.', 'error');
    return;
  }

  const workspace = document.getElementById('printOrientationWorkspace');
  if (workspace) workspace.hidden = false;
  orientationSku = sku;
  orientationDriveFile = null;
  orientationSavedRecord = null;
  orientationCurrentEuler = null;
  disposeOrientationViewer();
  const canvas = document.getElementById('printOrientationCanvas');
  if (canvas) canvas.style.visibility = 'hidden';
  setOrientationLoading(true);
  setOrientationViewerStatus('');
  setOrientationPreviewLoading('Finding model…');
  const meta = document.getElementById('printOrientationMeta');
  if (meta) meta.textContent = urgentOrientationLabel({ sku });
  canvas?.parentElement?.scrollIntoView({ block: 'nearest' });

  let alreadyCurrent = false;
  try {
    const metadataResponse = await fetch(`/api/print-queue/orientations/${encodeURIComponent(sku)}`, {
      headers: { Accept: 'application/json' },
    });
    const metadata = await readJsonResponse(metadataResponse, 'Failed to load orientation metadata');
    orientationDriveFile = metadata.driveFile || null;
    if (input && sku.startsWith('DRIVEFILE:') && orientationDriveFile) {
      input.value = orientationDriveFile.name;
      input.dataset.fileLabel = orientationDriveFile.name;
      input.dataset.orientationKey = sku;
    }
    orientationSavedRecord = metadata.orientation || null;
    renderOrientationMeta(metadata.status || '');
    if (!orientationDriveFile) {
      throw new Error(`No FORM/STL/3MF file found for ${sku}`);
    }

    if (orientationWalkthroughActive && metadata.status === 'current') {
      alreadyCurrent = true;
      if (Array.isArray(metadata.orientationRequests)) applyUrgentOrientationRequests(metadata.orientationRequests);
      else await fetchUrgentOrientations();
    } else {
      setOrientationPreviewLoading('Downloading model…');
      const modelResponse = await fetch(`/api/print-queue/stl/${encodeURIComponent(sku)}/download?raw=1&preview=1`, {
        headers: { Accept: 'application/octet-stream' },
      });
      if (!modelResponse.ok) {
        throw new Error(modelResponse.statusText || `Failed to load STL for ${sku}`);
      }

      const buffer = await modelResponse.arrayBuffer();
      setOrientationPreviewLoading('Preparing 3D preview…');
      await createOrientationViewer(
        buffer,
        metadata.status === 'current' && !orientationUsesFormPose() ? orientationSavedRecord?.orientation : null,
        orientationDriveFile.name
      );
      if (canvas) canvas.style.visibility = '';
      if (orientationUsesFormPose()) {
        setOrientationViewerStatus('Using the orientation saved in the FORM file. X/Y stay locked; Z is free for packing. Base mesh shown; textures and native edits are preserved in build files.', 'success');
      } else if (metadata.status === 'stale') {
        setOrientationViewerStatus('Drive file changed. Select the downward face again and save.', 'error');
      } else if (metadata.status === 'current') {
        setOrientationViewerStatus('Saved orientation loaded. Click another face to re-orient.', 'success');
      } else {
        setOrientationViewerStatus('Click the face that should point down.', 'info');
      }
    }
  } catch (err) {
    disposeOrientationViewer();
    orientationCurrentEuler = null;
    setOrientationViewerStatus(`Error: ${err.message}`, 'error');
    if (orientationWalkthroughActive) setWalkthroughMessage(err.message, 'error');
  } finally {
    setOrientationPreviewLoading();
    setOrientationLoading(false);
  }
  if (alreadyCurrent && urgentOrientationsLoaded) {
    if (urgentOrientationRequirements.some((item) => item.sku === sku)) {
      setWalkthroughMessage('This file was flagged again while it was being checked. Refresh the urgent list to review its latest version.', 'error');
    } else await continueOrientationWalkthrough();
  }
}

async function saveOrientation() {
  if (orientationLoading || orientationUsesFormPose() || !orientationSku || !orientationCurrentEuler || !orientationDriveFile?.id) return;
  const savedSku = orientationSku;
  let succeeded = false;
  let reloadModel = false;
  setOrientationLoading(true);
  setOrientationViewerStatus('Saving orientation...', 'info');

  try {
    const response = await fetch(`/api/print-queue/orientations/${encodeURIComponent(savedSku)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        orientation: orientationCurrentEuler,
        driveFileId: orientationDriveFile.id,
        driveModifiedTime: orientationDriveFile.modifiedTime || '',
      }),
    });
    const data = await readJsonResponse(response, 'Failed to save orientation');
    if (data.status !== 'current') throw new Error('The saved orientation does not match the model. Reload it and try again.');
    orientationDriveFile = data.driveFile;
    orientationSavedRecord = data.orientation;
    renderOrientationMeta(data.status);
    if (Array.isArray(data.orientationRequests)) applyUrgentOrientationRequests(data.orientationRequests);
    else if (orientationWalkthroughActive) await fetchUrgentOrientations();
    if (urgentOrientationsLoaded && !urgentOrientationRequirements.some((item) => item.sku === savedSku)) {
      walkthroughSavedSkus.add(savedSku);
    }
    if (!orientationWalkthroughActive) await loadSavedOrientations();
    setOrientationViewerStatus('Orientation saved. PreForm will lock X/Y and leave Z free.', 'success');
    try { window.localStorage.setItem('printModelOrientationUpdatedAt', String(Date.now())); } catch (err) { /* Availability polling still checks when storage is unavailable. */ }
    succeeded = true;
  } catch (err) {
    if (err.data?.code === 'PRINT_ORIENTATION_FILE_CHANGED') {
      reloadModel = true;
      orientationCurrentEuler = null;
      applyUrgentOrientationRequests(err.data.orientationRequired);
    }
    setOrientationViewerStatus(`Error: ${err.message}`, 'error');
    if (orientationWalkthroughActive) setWalkthroughMessage(err.message, 'error');
  } finally {
    setOrientationLoading(false);
  }
  if (reloadModel) {
    await loadOrientationSku();
    setWalkthroughMessage('The file changed. Review the reloaded model and choose its downward face again.', 'error');
  } else if (succeeded && orientationWalkthroughActive) {
    await continueOrientationWalkthrough();
  }
}

function resetOrientationView() {
  if (!orientationMesh || orientationUsesFormPose()) return;
  clearOrientationHighlight();
  orientationMesh.rotation.set(0, 0, 0);
  orientationCurrentEuler = null;
  setOrientationViewerStatus('View reset. Click the face that should point down.', 'info');
  setOrientationLoading(false);
}

document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('printSettingsForm');
  if (form) {
    form.addEventListener('submit', savePrintSettings);
  }

  const orientationForm = document.getElementById('printOrientationLookupForm');
  const orientationSaveBtn = document.getElementById('printOrientationSaveBtn');
  const orientationResetBtn = document.getElementById('printOrientationResetBtn');
  const savedList = document.getElementById('printOrientationSavedList');

  if (orientationForm) {
    orientationForm.addEventListener('submit', loadOrientationSku);
  }
  if (orientationSaveBtn) {
    orientationSaveBtn.addEventListener('click', saveOrientation);
  }
  if (orientationResetBtn) {
    orientationResetBtn.addEventListener('click', resetOrientationView);
  }
  if (savedList) {
    savedList.addEventListener('click', (event) => {
      const button = event.target instanceof Element
        ? event.target.closest('[data-orientation-sku]')
        : null;
      if (!button || orientationLoading) return;
      const input = document.getElementById('printOrientationSku');
      if (input) input.value = button.getAttribute('data-orientation-sku') || '';
      loadOrientationSku();
    });
  }

  document.getElementById('printOrientationStartBtn')?.addEventListener('click', () => startOrientationWalkthrough());
  document.getElementById('printOrientationRefreshBtn')?.addEventListener('click', refreshOrientationWalkthrough);
  document.getElementById('printOrientationClearUnusedBtn')?.addEventListener('click', clearUnusedOrientationFlags);
  document.getElementById('printOrientationSkipBtn')?.addEventListener('click', skipWalkthroughPart);
  document.getElementById('printOrientationWalkthroughList')?.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('[data-urgent-orientation-sku]') : null;
    if (button && !orientationLoading) loadWalkthroughPart(button.dataset.urgentOrientationSku);
  });

  const params = new URLSearchParams(window.location.search);
  const orientSku = String(params.get('orient') || '').trim().toUpperCase();
  if (params.get('walkthrough') === 'urgent') {
    window.setTimeout(() => startOrientationWalkthrough(orientSku), 0);
  } else if (orientSku) {
    const input = document.getElementById('printOrientationSku');
    if (input) input.value = orientSku;
    window.setTimeout(() => loadOrientationSku(), 0);
  }

  if (params.get('walkthrough') !== 'urgent') {
    fetchPrintSettings();
    loadSavedOrientations();
    fetchUrgentOrientations();
  }
});

function urgentOrientationLabel(item) {
  return item.sku.startsWith('DRIVEFILE:') ? (item.driveFile?.name || 'Custom file') : item.sku;
}

function setWalkthroughMessage(message, type = 'info') {
  const el = document.getElementById('printUrgentOrientationMessage');
  if (el) { el.textContent = message; el.dataset.type = type; }
}

function applyUrgentOrientationRequests(requirements) {
  const unique = new Map();
  (Array.isArray(requirements) ? requirements : []).forEach((item) => {
    if (item?.sku) unique.set(item.sku, item);
  });
  urgentOrientationRequirements = [...unique.values()];
  urgentOrientationRequirements.forEach((item) => walkthroughSavedSkus.delete(item.sku));
  urgentOrientationsLoaded = true;
  renderOrientationWalkthrough();
}

function renderOrientationWalkthrough() {
  const active = orientationWalkthroughActive;
  const remaining = urgentOrientationRequirements.length;
  const complete = active && urgentOrientationsLoaded && remaining === 0;
  const pageTitle = document.getElementById('printConfigPageTitle');
  if (pageTitle) pageTitle.textContent = active ? 'Orient urgent STLs' : 'Print Config';
  const description = document.getElementById('printConfigPageDescription');
  if (description) description.textContent = active
    ? 'Work through the files blocking your next SLS build.'
    : 'Configure where print queue tools find SKU-named FORM, STL and 3MF files.';
  const panel = document.getElementById('printUrgentOrientationPanel');
  if (panel) {
    panel.hidden = !active && remaining === 0;
    panel.dataset.complete = String(complete);
    const badge = panel.querySelector('.print-orientation-urgent__badge');
    if (badge) badge.textContent = complete ? 'Complete' : 'Urgent';
  }
  const title = document.getElementById('printUrgentOrientationTitle');
  if (title) title.textContent = complete ? 'No required orientations remaining'
    : (active ? 'Urgent orientation walkthrough' : 'STLs waiting for orientation');
  const progress = document.getElementById('printUrgentOrientationProgress');
  if (progress) progress.textContent = !urgentOrientationsLoaded ? 'Loading the urgent list…'
    : `${walkthroughSavedSkus.size ? `${walkthroughSavedSkus.size} saved · ` : ''}${remaining} urgent ${remaining === 1 ? 'file' : 'files'} remaining.`;
  const steps = document.getElementById('printOrientationWalkthroughSteps');
  if (steps) steps.hidden = !active || complete || !urgentOrientationsLoaded;
  const start = document.getElementById('printOrientationStartBtn');
  if (start) { start.hidden = active; start.disabled = orientationLoading || !remaining; }
  const refresh = document.getElementById('printOrientationRefreshBtn');
  if (refresh) refresh.disabled = orientationLoading;
  const clearUnused = document.getElementById('printOrientationClearUnusedBtn');
  if (clearUnused) clearUnused.disabled = orientationLoading;
  const back = document.getElementById('printOrientationReturnBtn');
  if (back) {
    back.hidden = !complete;
    back.href = orientationBuildReturnUrl();
  }
  for (const id of ['printConfigSourcePanel', 'printConfigSourceControls', 'printOrientationLookupForm', 'printOrientationSavedList']) {
    const el = document.getElementById(id);
    if (el) el.hidden = active;
  }
  const modelTitle = document.getElementById('printOrientationTitle');
  const current = urgentOrientationRequirements.find((item) => item.sku === orientationSku);
  if (modelTitle) modelTitle.textContent = active && current ? `Orient ${urgentOrientationLabel(current)}` : 'Part Orientation Library';
  const workspace = document.getElementById('printOrientationWorkspace');
  if (workspace && active && (complete || !urgentOrientationsLoaded)) workspace.hidden = true;
  const save = document.getElementById('printOrientationSaveBtn');
  if (save) save.textContent = active ? 'Save & next' : 'Save Orientation';
  const skip = document.getElementById('printOrientationSkipBtn');
  if (skip) { skip.hidden = !active; skip.disabled = orientationLoading || remaining < 2; }
  const list = document.getElementById('printOrientationWalkthroughList');
  if (list) {
    list.hidden = !active;
    list.innerHTML = `<div class="print-orientation-list__head">Flagged files · ${remaining} remaining</div>`
      + urgentOrientationRequirements.map((item) => `
        <button type="button" class="print-orientation-saved" data-urgent-orientation-sku="${escapeHtmlAttribute(item.sku)}"
          ${item.sku === orientationSku ? 'aria-current="step"' : ''} ${orientationLoading ? 'disabled' : ''}>
          <span>${escapeHtml(urgentOrientationLabel(item))}</span>
          <small>${escapeHtml(item.driveFile?.name || '')} · ${item.status === 'stale' ? 'File changed — reorient' : 'Needs orientation'}</small>
        </button>
      `).join('');
  }
}

async function fetchUrgentOrientations() {
  try {
    const response = await fetch('/api/print-queue/orientation-requests', { headers: { Accept: 'application/json' } });
    const data = await readJsonResponse(response, 'Could not load urgent orientations');
    applyUrgentOrientationRequests(data.requirements);
    setWalkthroughMessage('');
    return true;
  } catch (err) {
    urgentOrientationsLoaded = false;
    renderOrientationWalkthrough();
    setWalkthroughMessage(`${err.message}. Use Refresh urgent list to try again.`, 'error');
    return false;
  }
}

async function loadWalkthroughPart(sku) {
  if (orientationLoading) return;
  const input = document.getElementById('printOrientationSku');
  if (input) input.value = sku;
  setWalkthroughMessage('Select the downward face, check the pose, then choose Save & next.');
  await loadOrientationSku();
}

async function clearUnusedOrientationFlags() {
  const button = document.getElementById('printOrientationClearUnusedBtn');
  if (orientationLoading || button?.disabled) return;
  if (button) button.disabled = true;
  try {
    const data = await readJsonResponse(await fetch('/api/print-queue/orientation-requests/clear-unused', {
      method: 'POST', headers: { Accept: 'application/json' },
    }), 'Could not clear unused orientation flags');
    applyUrgentOrientationRequests(data.requirements);
    if (orientationWalkthroughActive && !urgentOrientationRequirements.some(item => item.sku === orientationSku)) {
      await continueOrientationWalkthrough();
    }
    setWalkthroughMessage(data.removedCount
      ? `Cleared ${data.removedCount} unused orientation ${data.removedCount === 1 ? 'flag' : 'flags'}.`
      : 'No unused flags found. Remaining files are needed by queued work or pending build parts.', 'success');
  } catch (err) { setWalkthroughMessage(err.message, 'error'); }
  finally { if (button) button.disabled = orientationLoading; }
}

async function continueOrientationWalkthrough() {
  if (!orientationWalkthroughActive || !urgentOrientationsLoaded) return;
  if (!urgentOrientationRequirements.length) {
    disposeOrientationViewer();
    orientationCurrentEuler = null;
    renderOrientationWalkthrough();
    setWalkthroughMessage('Orientations are ready. Return to SLS builds and run the file check again before packing.', 'success');
    return;
  }
  await loadWalkthroughPart(urgentOrientationRequirements[0].sku);
}

function orientationBuildReturnUrl() {
  const fallback = '/print_build.html?orientationReady=1';
  const requested = new URLSearchParams(window.location.search).get('returnTo');
  if (!requested) return fallback;
  try {
    const target = new URL(requested, window.location.origin);
    if (target.origin !== window.location.origin || target.pathname !== '/print_build.html') return fallback;
    target.searchParams.set('orientationReady', '1');
    return `${target.pathname}${target.search}`;
  } catch (_) { return fallback; }
}

async function startOrientationWalkthrough(preferredSku = '') {
  if (orientationLoading) return;
  orientationWalkthroughActive = true;
  const url = new URL(window.location.href);
  url.searchParams.set('walkthrough', 'urgent');
  window.history.replaceState(null, '', url);
  setOrientationLoading(true);
  const loaded = await fetchUrgentOrientations();
  setOrientationLoading(false);
  if (!loaded) return;
  const preferred = urgentOrientationRequirements.find((item) => item.sku === preferredSku);
  if (preferred) await loadWalkthroughPart(preferred.sku);
  else await continueOrientationWalkthrough();
}

async function refreshOrientationWalkthrough() {
  if (orientationLoading) return;
  setOrientationLoading(true);
  const loaded = await fetchUrgentOrientations();
  setOrientationLoading(false);
  if (loaded && orientationWalkthroughActive
    && (!orientationMesh || !urgentOrientationRequirements.some((item) => item.sku === orientationSku))) {
    await continueOrientationWalkthrough();
  }
}

async function skipWalkthroughPart() {
  if (orientationLoading || urgentOrientationRequirements.length < 2) return;
  const index = urgentOrientationRequirements.findIndex((item) => item.sku === orientationSku);
  const next = urgentOrientationRequirements[(index + 1) % urgentOrientationRequirements.length];
  await loadWalkthroughPart(next.sku);
  setWalkthroughMessage('The previous file is still flagged. You can return to it in the list.');
}
