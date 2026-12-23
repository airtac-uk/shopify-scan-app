function createSafeWebGlRenderer(THREE, canvas) {
  const options = { antialias: true, alpha: false, powerPreference: 'high-performance' };
  const context = canvas.getContext('webgl2', options)
    || canvas.getContext('webgl', options)
    || canvas.getContext('experimental-webgl', options);
  if (!context) throw new Error('WebGL is not available in this browser.');

  // Some mobile drivers return null when Three checks shader precision.
  if (typeof context.getShaderPrecisionFormat === 'function') {
    const precision = context.getShaderPrecisionFormat.bind(context);
    const safePrecision = (shader, type) => precision(shader, type) || { rangeMin: 127, rangeMax: 127, precision: 23 };
    try {
      context.getShaderPrecisionFormat = safePrecision;
      if (!context.getShaderPrecisionFormat(context.VERTEX_SHADER, context.HIGH_FLOAT)) {
        Object.defineProperty(context, 'getShaderPrecisionFormat', { value: safePrecision });
      }
    } catch { /* A read-only context must use its native method. */ }
  }
  return new THREE.WebGLRenderer({ ...options, canvas, context, precision: 'mediump' });
}

export function createPrintPreviewRenderer({ THREE, OrbitControls, canvas, geometry }) {
  const radius = geometry.boundingSphere?.radius;
  const elevation = -geometry.boundingBox?.min.z;
  if (!Number.isFinite(radius) || radius <= 0 || !Number.isFinite(elevation)) {
    throw new Error('This model has no displayable geometry.');
  }
  const renderer = createSafeWebGlRenderer(THREE, canvas);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x0b1420);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(36, 1, radius / 100, radius * 40);
  // The download already has the saved print pose. PreForm's downward axis is −Z.
  camera.up.set(0, 0, 1);
  const controls = new OrbitControls(camera, canvas);
  controls.minDistance = radius * 0.3;
  controls.enableDamping = false;

  // Dispose the viewer's GPU buffers independently while sharing cached vertex arrays.
  const surface = new THREE.BufferGeometry();
  surface.setAttribute('position', geometry.getAttribute('position'));
  surface.setAttribute('normal', geometry.getAttribute('normal'));
  surface.setIndex(geometry.index);
  surface.boundingSphere = geometry.boundingSphere;
  const material = new THREE.MeshStandardMaterial({
    color: 0xa9d4f4, roughness: 0.58, metalness: 0.05, side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(surface, material);
  mesh.position.z = elevation;
  const grid = new THREE.GridHelper(radius * 3.6, 24, 0x6791b4, 0x435f7d);
  grid.rotation.x = Math.PI / 2;
  grid.position.z = -radius * 0.001;
  grid.material.transparent = true;
  grid.material.opacity = 0.36;
  grid.material.depthWrite = false;
  const sky = new THREE.HemisphereLight(0xffffff, 0x798fa8, 1.55);
  sky.position.set(0, 0, 1);
  const key = new THREE.DirectionalLight(0xfff6eb, 2.25);
  key.position.set(-3, -4, 6);
  const fill = new THREE.DirectionalLight(0xb4dcff, 1.45);
  fill.position.set(4, 2, 1);
  scene.add(mesh, grid, sky, key, fill);

  let distance = 0;
  let destroyed = false;
  function draw() {
    grid.visible = camera.position.z > 0;
    renderer.render(scene, camera);
  }
  function reset() {
    if (destroyed) return;
    controls.target.copy(mesh.position);
    camera.position.set(1.35, -1.85, 1.18).setLength(distance).add(controls.target);
    controls.update();
  }
  function resize() {
    if (destroyed) return;
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    const halfAngle = Math.atan(Math.tan(camera.fov * Math.PI / 360) * Math.min(camera.aspect, 1));
    const previous = distance;
    distance = radius * 1.08 / Math.sin(halfAngle);
    controls.maxDistance = distance * 5;
    camera.far = controls.maxDistance + radius * 8;
    camera.updateProjectionMatrix();
    if (previous) {
      camera.position.sub(controls.target).multiplyScalar(distance / previous).add(controls.target);
    } else {
      reset();
    }
    draw();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  controls.addEventListener('change', draw);
  return {
    reset,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      observer.disconnect();
      controls.removeEventListener('change', draw);
      controls.dispose();
      surface.dispose();
      material.dispose();
      grid.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
