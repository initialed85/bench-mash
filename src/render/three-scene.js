/**
 * MASH — the scene. The only module in `src/render/` that constructs a `WebGLRenderer` or touches
 * the DOM; everything else here is pure and testable in node (AGENTS.md, and the reason most of
 * this ticket's acceptance checks run in CI without a GPU).
 *
 * Draw-call budget (DESIGN.md "Performance budget"): **1 instanced mesh for particles, +1 for
 * emoji**, and nothing per effect kind. That is what `syncParticles` buys — a ring, a burst and a
 * ribbon are all just particles with different sizes, so adding an effect to the vocabulary adds no
 * draw call. Everything else in the scene is fixed-size chrome: a background wash, a starfield and
 * a flash overlay, five renderables in total.
 *
 * The glow texture is generated at boot from a canvas gradient (`glow.js`) — there is no image file
 * anywhere in this repo, by DESIGN.md's rule and by a scaffold test that would fail if one appeared.
 */
import * as THREE from '../../vendor/three.module.min.js';

import { GLOW_SIZE, makeGlowCanvas } from './glow.js';
import { STAR_COUNT, fillStars } from './camera-fx.js';

/* World extents the model's normalised [0,1] position space maps onto. Chosen so the playfield is
 * about 6 units tall at the default camera distance — the model never learns about these numbers,
 * which is the point: it works in [0,1] and the renderer owns the projection. */
export const WORLD_HEIGHT = 6;
export function worldWidthFor(aspect) {
  return WORLD_HEIGHT * Math.max(0.2, aspect || 1);
}

/** Vertex shader: additive glow quad, one instance per particle, all sizing done on the GPU. */
const PARTICLE_VERT = /* glsl */`
  attribute vec2 iPos;      /* world-space centre, written by the compaction pass */
  attribute float iSize;
  attribute float iHue;     /* hue, saturation, luminance — converted on the GPU, not per frame */
  attribute float iSat;
  attribute float iLum;
  attribute float iLife;
  uniform float uPixelScale;
  varying vec2 vUv;
  varying vec3 vHsl;
  varying float vLife;

  vec3 hsl2rgb(vec3 c) {
    vec3 rgb = clamp(abs(mod(c.x * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
    return c.z + c.y * (rgb - 0.5) * (1.0 - abs(2.0 * c.z - 1.0));
  }

  void main() {
    vUv = uv;
    vHsl = vec3(iHue, iSat, iLum);
    vLife = iLife;
    vec4 mv = modelViewMatrix * vec4(iPos, 0.0, 1.0);
    /* billboard: offset in view space so the quad always faces the camera regardless of shake */
    mv.xy += position.xy * iSize * uPixelScale;
    gl_Position = projectionMatrix * mv;
  }
`;

const PARTICLE_FRAG = /* glsl */`
  uniform sampler2D uGlow;
  varying vec2 vUv;
  varying vec3 vHsl;
  varying float vLife;

  vec3 hsl2rgb(vec3 c) {
    vec3 rgb = clamp(abs(mod(c.x * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
    return c.z + c.y * (rgb - 0.5) * (1.0 - abs(2.0 * c.z - 1.0));
  }

  void main() {
    float sprite = texture2D(uGlow, vUv).a;
    if (sprite < 0.01) discard;
    /* fade in over the first fifth of life, out over the last two thirds: a particle that pops
     * fully-lit on spawn reads as a flicker rather than an emission */
    float fade = smoothstep(0.0, 0.2, 1.0 - vLife) * vLife;
    vec3 rgb = hsl2rgb(vHsl);
    gl_FragColor = vec4(rgb * sprite, sprite * fade);
  }
`;

const EMOJI_VERT = /* glsl */`
  attribute vec2 iPos;
  attribute float iScale;
  attribute float iSpin;
  attribute float iGlyph;
  attribute float iLife;
  varying vec2 vUv;
  varying float vGlyph;
  varying float vLife;

  void main() {
    /* rotate the quad in its own plane before projecting — emoji tumbling is most of the charm */
    float c = cos(iSpin);
    float s = sin(iSpin);
    vec2 p = mat2(c, -s, s, c) * position.xy * iScale;
    vUv = uv;
    vGlyph = iGlyph;
    vLife = iLife;
    vec4 mv = modelViewMatrix * vec4(iPos, 0.0, 1.0);
    mv.xy += p;
    gl_Position = projectionMatrix * mv;
  }
`;

const EMOJI_FRAG = /* glsl */`
  uniform sampler2D uAtlas;
  uniform vec2 uAtlasGrid;
  varying vec2 vUv;
  varying float vGlyph;
  varying float vLife;

  void main() {
    /* glyph index -> cell offset in the atlas grid; one texture, one draw call, no texture swaps.
     * The grid is a vec2 because the tofu-fallback atlas is not square (six shapes bake 3x2), and
     * v is flipped here to pair with texture.flipY = false on the CanvasTexture — together those
     * keep every glyph upright and its row correct (see src/render/emoji-atlas.js header). */
    float idx = floor(vGlyph + 0.5);
    float col = mod(idx, uAtlasGrid.x);
    float row = floor(idx / uAtlasGrid.x);
    vec2 cellUv = (vec2(vUv.x, 1.0 - vUv.y) + vec2(col, row)) / uAtlasGrid;
    vec4 tex = texture2D(uAtlas, cellUv);
    if (tex.a < 0.02) discard;
    gl_FragColor = vec4(tex.rgb, tex.a * vLife);
  }
`;

/** A unit quad centred on the origin; every instance scales and positions itself. */
function unitQuad() {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(
    [-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  return g;
}

/**
 * Build the scene graph: camera, background wash, starfield, the two instanced meshes, flash
 * overlay. Exported separately from `createRenderer` so a test can build the whole graph with no
 * GL context and count what it contains.
 *
 * @param {object} deps
 * @param {object} deps.buffers particle buffers from `createParticleBuffers`
 * @param {object} [deps.rng] for starfield positions (never `Math.random`)
 */
export function buildSceneGraph(deps) {
  const buffers = deps.buffers;
  const rng = deps.rng || null;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  camera.position.set(0, 0, 6);

  /* ---- background wash: a single full-screen quad, hue drifting with hype ---------------- */
  const washGeo = new THREE.PlaneGeometry(2, 2);
  const washMat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: { uHue: { value: 0.6 }, uHype: { value: 0 } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 1.0, 1.0); }',
    fragmentShader: /* glsl */`
      uniform float uHue; uniform float uHype; varying vec2 vUv;
      vec3 hsl2rgb(vec3 c){ vec3 rgb = clamp(abs(mod(c.x*6.0+vec3(0.0,4.0,2.0),6.0)-3.0)-1.0,0.0,1.0);
        return c.z + c.y*(rgb-0.5)*(1.0-abs(2.0*c.z-1.0)); }
      void main(){
        /* darker at the edges: a vignette keeps the eye on the middle of the screen where the
         * toddler is actually touching, and gives the glow something to sit against */
        float d = distance(vUv, vec2(0.5));
        float lum = 0.035 + uHype * 0.05 - d * 0.03;
        gl_FragColor = vec4(hsl2rgb(vec3(uHue, 0.55, max(lum, 0.0))), 1.0);
      }
    `,
  });
  const wash = new THREE.Mesh(washGeo, washMat);
  wash.frustumCulled = false;
  wash.renderOrder = -10;
  scene.add(wash);

  /* ---- starfield: fixed point cloud, stretched by the warp uniform ---------------------- */
  const starArr = {
    x: new Float32Array(STAR_COUNT),
    y: new Float32Array(STAR_COUNT),
    z: new Float32Array(STAR_COUNT),
    b: new Float32Array(STAR_COUNT),
  };
  const filled = fillStars(starArr, rng, STAR_COUNT);
  const starGeo = new THREE.BufferGeometry();
  const starPos = new Float32Array(STAR_COUNT * 3);
  for (let i = 0; i < filled; i++) {
    starPos[i * 3] = (starArr.x[i] - 0.5) * worldWidthFor(1);
    starPos[i * 3 + 1] = (starArr.y[i] - 0.5) * WORLD_HEIGHT;
    starPos[i * 3 + 2] = -starArr.z[i] * 12 - 1;
  }
  starGeo.setAttribute('position', new THREE.Float32BufferAttribute(starPos, 3));
  const starMat = new THREE.PointsMaterial({
    size: 0.045, color: 0xbfd4ff, transparent: true, opacity: 0.75,
    blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true,
  });
  const stars = new THREE.Points(starGeo, starMat);
  stars.frustumCulled = false;
  stars.renderOrder = -5;
  scene.add(stars);

  /* ---- glow sprite: generated at boot, never loaded -------------------------------------
   *
   * A canvas is not optional in a browser, but "degrade, don't die" is this codebase's rule (see
   * main.js's WebGL guard), so a context we cannot get costs us the glow's softness and nothing
   * else: a 1px white texture still draws every particle, they just stop looking like light. */
  let glowTexture;
  let glowCanvas = null;
  try {
    glowCanvas = makeGlowCanvas({ size: GLOW_SIZE, canvasFactory: deps.canvasFactory });
    glowTexture = new THREE.CanvasTexture(glowCanvas);
    glowTexture.needsUpdate = true;
  } catch (err) {
    console.warn('MASH: glow sprite unavailable, particles will be unblurred:', err && err.message);
    const one = new Uint8Array([255, 255, 255, 255]);
    glowTexture = new THREE.DataTexture(one, 1, 1, THREE.RGBAFormat);
    glowTexture.needsUpdate = true;
  }

  /* ---- particles: instanced quad, one draw call ----------------------------------------- */
  const particleGeo = new THREE.InstancedBufferGeometry();
  const quad = unitQuad();
  particleGeo.setAttribute('position', quad.getAttribute('position'));
  particleGeo.setAttribute('uv', quad.getAttribute('uv'));
  particleGeo.setIndex(quad.getIndex());
  /* Every instanced attribute wraps a caller-owned array from the buffers, which is what makes the
   * zero-reallocation check assertable: the attribute keeps the identity of the array it was given
   * and `needsUpdate` is the only thing that changes between frames. */
  particleGeo.setAttribute('iPos', new THREE.InstancedBufferAttribute(buffers.ppos, 2)
    .setUsage(THREE.DynamicDrawUsage));
  particleGeo.setAttribute('iSize', new THREE.InstancedBufferAttribute(buffers.psize, 1));
  particleGeo.setAttribute('iHue', new THREE.InstancedBufferAttribute(buffers.phue, 1));
  particleGeo.setAttribute('iSat', new THREE.InstancedBufferAttribute(buffers.psat, 1));
  particleGeo.setAttribute('iLum', new THREE.InstancedBufferAttribute(buffers.plum, 1));
  particleGeo.setAttribute('iLife', new THREE.InstancedBufferAttribute(buffers.plife, 1));
  particleGeo.instanceCount = 0;

  const particleMat = new THREE.ShaderMaterial({
    uniforms: { uGlow: { value: glowTexture }, uPixelScale: { value: 1 } },
    vertexShader: PARTICLE_VERT,
    fragmentShader: PARTICLE_FRAG,
    transparent: true,
    blending: THREE.AdditiveBlending, /* overlapping particles brighten: that is the fake bloom */
    depthWrite: false,
    depthTest: false,
  });
  const particles = new THREE.Mesh(particleGeo, particleMat);
  particles.frustumCulled = false; /* instances move every frame; culling would need per-instance bounds */
  particles.renderOrder = 1;
  scene.add(particles);

  /* ---- emoji: a second instanced mesh, still one draw call ------------------------------- */
  const emojiGeo = new THREE.InstancedBufferGeometry();
  emojiGeo.setAttribute('position', quad.getAttribute('position'));
  emojiGeo.setAttribute('uv', quad.getAttribute('uv'));
  emojiGeo.setIndex(quad.getIndex());
  emojiGeo.setAttribute('iPos', new THREE.InstancedBufferAttribute(buffers.epos, 2));
  emojiGeo.setAttribute('iScale', new THREE.InstancedBufferAttribute(buffers.escale, 1));
  emojiGeo.setAttribute('iSpin', new THREE.InstancedBufferAttribute(buffers.espin, 1));
  emojiGeo.setAttribute('iGlyph', new THREE.InstancedBufferAttribute(buffers.eglyph, 1));
  emojiGeo.setAttribute('iLife', new THREE.InstancedBufferAttribute(buffers.elife, 1));
  emojiGeo.instanceCount = 0;

  /* #6 owns the atlas itself and tells us the grid it used. A scalar `atlasCells` still works for
   * square atlases, but the vec2 is what the shader needs: the tofu fallback bakes 3x2. */
  const atlasCells = deps.atlasCells ?? 4;
  const atlasGrid = deps.atlasGrid && deps.atlasGrid.cols > 0 && deps.atlasGrid.rows > 0
    ? deps.atlasGrid
    : { cols: atlasCells, rows: atlasCells };
  const emojiMat = new THREE.ShaderMaterial({
    uniforms: {
      uAtlas: { value: deps.atlasTexture || null },
      uAtlasGrid: { value: new THREE.Vector2(atlasGrid.cols, atlasGrid.rows) },
    },
    vertexShader: EMOJI_VERT,
    fragmentShader: EMOJI_FRAG,
    transparent: true,
    depthWrite: false,
    depthTest: false,
  });
  const emoji = new THREE.Mesh(emojiGeo, emojiMat);
  emoji.frustumCulled = false;
  emoji.renderOrder = 2;
  scene.add(emoji);

  /* ---- flash overlay: the only thing the flash governor's output ever becomes ------------ */
  const flashMat = new THREE.MeshBasicMaterial({
    color: 0xffffff, transparent: true, opacity: 0,
    blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false,
  });
  const flash = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), flashMat);
  flash.frustumCulled = false;
  flash.renderOrder = 20;
  /* Hidden until a flash actually happens: a full-screen additive quad at opacity 0 still costs a
   * draw call and a full-screen blend, which is the most expensive nothing in the scene. The flash
   * governor (#4) owns when it appears; this only decides whether it costs anything while idle. */
  flash.visible = false;
  scene.add(flash);

  return { scene, camera, wash, washMat, stars, starMat, particles, particleGeo, particleMat,
    emoji, emojiGeo, emojiMat, flash, flashMat, glowTexture, glowCanvas, starArr };
}

/**
 * Push one frame's compacted buffers into the GPU-side attributes.
 *
 * Writes straight into the typed arrays the instanced attributes already wrap, then bumps
 * `needsUpdate` — no reallocation, no new attribute objects, and the attribute arrays keep the
 * identity they were created with. That is the zero-reallocation invariant the tests assert.
 */
export function pushToGpu(graph, counts) {
  const pg = graph.particleGeo;
  pg.instanceCount = counts.particles;
  /* Flagging every attribute every frame is deliberate: partial uploads (`addUpdateRange`) would
   * need bookkeeping per attribute to stay correct, and the whole point of the fixed-size buffers
   * is that the GPU upload is bounded and predictable rather than minimal. */
  for (const name of ['iPos', 'iSize', 'iHue', 'iSat', 'iLum', 'iLife']) {
    pg.getAttribute(name).needsUpdate = true;
  }

  const eg = graph.emojiGeo;
  eg.instanceCount = counts.emoji;
  for (const name of ['iPos', 'iScale', 'iSpin', 'iGlyph', 'iLife']) {
    eg.getAttribute(name).needsUpdate = true;
  }
}

/**
 * Apply the quality scalar and the DPR clamp to the live renderer.
 *
 * Called only when the values actually changed: `setPixelRatio` reallocates the drawing buffer, so
 * doing it every frame would be the single most expensive thing in the loop.
 */
export function applyQuality(graph, renderer, quality, dpr, worldSize) {
  const { camera } = graph;
  if (worldSize && (worldSize.width || worldSize.height)) {
    camera.aspect = worldSize.width / worldSize.height;
    camera.updateProjectionMatrix();
  }
  if (renderer && dpr && renderer.getPixelRatio && renderer.getPixelRatio() !== dpr) {
    renderer.setPixelRatio(dpr);
    if (worldSize && worldSize.width) renderer.setSize(worldSize.width, worldSize.height, false);
  }
  /* glow tightens as quality falls: fewer, brighter particles read better than many dim ones */
  const scale = 0.75 + quality * 0.5;
  if (graph.particleMat) graph.particleMat.uniforms.uPixelScale.value = scale;
}

export { THREE };