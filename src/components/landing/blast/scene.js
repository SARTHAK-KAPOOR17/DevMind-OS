import {
  AdditiveBlending, BufferAttribute, BufferGeometry, Color, DynamicDrawUsage, Group, HalfFloatType, InstancedBufferAttribute,
  InstancedBufferGeometry, InstancedMesh, LinearSRGBColorSpace, Mesh, Object3D, PerspectiveCamera, PlaneGeometry, Points, Scene,
  ShaderMaterial, Vector2, Vector3, WebGLRenderer, WebGLRenderTarget,
} from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { affectedBy, createGraph, createRandom } from './graph.js';
import { crystal, dust, edge, finish, fire, sparks } from './shaders.js';

const INTRO = 3.2;
/** Seconds from one file to the files that import it. */
const STEP = 0.42;
const FIRST_STEP = 0.3;
/** The changed file comes back, and the reached files cool down. */
const BACK = 5.2;
const END = 7.2;
/** Without a visitor's click a file breaks by itself. */
const FIRST_BREAK = 5.5;
const NEXT_BREAK = 10;

const clamp = (value, low = 0, high = 1) => Math.min(high, Math.max(low, value));
const mix = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);
const between = (from, to, value) => ease(clamp((value - from) / (to - from)));

/** A long crystal with six sides. */
function createCrystal() {
  const ring = (y, radius) => Array.from({ length: 6 }, (_, i) => [Math.cos((i * Math.PI) / 3) * radius, y, Math.sin((i * Math.PI) / 3) * radius]);
  const high = ring(0.3, 0.5);
  const low = ring(-0.25, 0.5);
  const corners = [];
  for (let i = 0; i < 6; i++) {
    const j = (i + 1) % 6;
    corners.push([0, 1, 0], high[j], high[i]);
    corners.push(high[i], high[j], low[i], high[j], low[j], low[i]);
    corners.push([0, -1, 0], low[i], low[j]);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(corners.flat()), 3));
  return geometry;
}

/** What the camera sees at each place of the page. The weights say which of the three pictures is shown. */
function createPath(isNarrow) {
  const top = (id) => {
    const element = document.getElementById(id);
    return element ? element.getBoundingClientRect().top + window.scrollY : 0;
  };
  const high = window.innerHeight;
  const end = Math.max(document.documentElement.scrollHeight - high, 1);
  const features = top('features');
  const side = isNarrow ? 0 : 0.245;
  const hero = isNarrow ? { far: 19, up: -0.16, dim: 0.5 } : { far: 13.4, up: 0.035, dim: 1 };
  const path = [
    { at: 0, side, ...hero, cluster: 1, curtain: 0, field: 0 },
    { at: features - high * 0.55, side: side * 0.75, far: hero.far, up: 0, dim: 0.62, cluster: 1, curtain: 0, field: 0 },
    { at: features + high * 0.35, side: 0, far: 12.5, up: 0, dim: 0.6, cluster: 0, curtain: 1, field: 0 },
    { at: top('demo') - high * 0.3, side: 0, far: 11.5, up: 0, dim: 0.6, cluster: 0, curtain: 1, field: 0 },
    { at: top('stack') - high * 0.35, side: 0, far: 8.5, up: 0, dim: 0.62, cluster: 0, curtain: 0, field: 1 },
    { at: end, side: 0, far: 3.5, up: 0, dim: 0.62, cluster: 0, curtain: 0, field: 1 },
  ];
  path.forEach((stop, index) => {
    if (index > 0) stop.at = Math.max(stop.at, path[index - 1].at + 1);
  });
  return path;
}

function lookAt(path, scroll) {
  const next = path.findIndex((stop) => stop.at > scroll);
  if (next === 0) return path[0];
  if (next < 0) return path[path.length - 1];
  const a = path[next - 1];
  const b = path[next];
  const t = ease((scroll - a.at) / (b.at - a.at));
  return Object.fromEntries(Object.keys(a).map((key) => [key, mix(a[key], b[key], t)]));
}

/**
 * Draws the picture into the canvas until dispose() is called.
 * `isCalm` is for people who asked their device for less movement: nothing flies, shakes or breaks by itself.
 */
export function createBlastScene(canvas, label, { isCalm = false, onChange = () => {} } = {}) {
  const renderer = new WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
  renderer.setClearColor(0x010204, 1);
  renderer.outputColorSpace = LinearSRGBColorSpace;
  const scene = new Scene();
  const camera = new PerspectiveCamera(40, 1, 0.1, 80);
  const world = new Group();
  scene.add(world);

  const graph = createGraph();
  const count = graph.files.length;
  const random = createRandom(5);
  const size = new Vector2(1, 1);
  const uniforms = { uTime: { value: 0 }, uDim: { value: 1 }, uFog: { value: 12 }, uSize: { value: size }, uScale: { value: 1 }, uLines: { value: 1 } };
  const glowing = { transparent: true, depthWrite: false, blending: AdditiveBlending };

  // Crystals
  const inner = new Color(0x6f5ce0);
  const outer = new Color(0x4394d8);
  const nodes = graph.files.map((file) => {
    const far = Math.hypot(...file.cluster);
    return {
      file,
      tone: inner.clone().lerp(outer, clamp((far - 1.5) / 1.5)),
      size: file.kind === 'shared' ? 0.2 : mix(0.1, 0.165, random()),
      start: file.cluster.map((value) => value * (2.2 + random() * 2.5) + (random() - 0.5) * 5),
      wait: random() * 0.9,
      phase: random() * Math.PI * 2,
      tilt: (random() - 0.5) * 0.5,
      place: new Vector3(),
      moved: new Vector3(),
      speed: new Vector3(),
      hitAt: Infinity,
    };
  });
  const crystalShape = createCrystal();
  const nodeTone = new Float32Array(count * 3);
  nodes.forEach((node, index) => node.tone.toArray(nodeTone, index * 3));
  const nodeState = new InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(DynamicDrawUsage);
  crystalShape.setAttribute('tone', new InstancedBufferAttribute(nodeTone, 3));
  crystalShape.setAttribute('state', nodeState);
  const crystalMaterial = new ShaderMaterial({ vertexShader: crystal.vertex, fragmentShader: crystal.fragment, uniforms });
  const crystals = new InstancedMesh(crystalShape, crystalMaterial, count);
  crystals.instanceMatrix.setUsage(DynamicDrawUsage);
  crystals.frustumCulled = false;
  world.add(crystals);

  // Splinters of the file that breaks
  const SPLINTERS = 46;
  const splinters = Array.from({ length: SPLINTERS }, () => ({
    way: new Vector3(random() - 0.5, random() - 0.5, random() - 0.5).normalize().multiplyScalar(1.6 + random() * 5),
    spin: new Vector3(random() * 9, random() * 9, random() * 9),
    size: 0.03 + random() * 0.055,
  }));
  const splinterShape = createCrystal();
  const splinterState = new InstancedBufferAttribute(new Float32Array(SPLINTERS * 4), 4).setUsage(DynamicDrawUsage);
  splinterShape.setAttribute('tone', new InstancedBufferAttribute(new Float32Array(SPLINTERS * 3).fill(0.8), 3));
  splinterShape.setAttribute('state', splinterState);
  const splinterMesh = new InstancedMesh(splinterShape, crystalMaterial, SPLINTERS);
  splinterMesh.frustumCulled = false;
  splinterMesh.visible = false;
  world.add(splinterMesh);

  // Connections
  const PARTS = 18;
  const strip = new InstancedBufferGeometry();
  const stripPoints = [];
  const stripIndex = [];
  for (let i = 0; i <= PARTS; i++) stripPoints.push(i / PARTS, -1, 0, i / PARTS, 1, 0);
  for (let i = 0; i < PARTS; i++) stripIndex.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 2, i * 2 + 1, i * 2 + 3);
  strip.setAttribute('position', new BufferAttribute(new Float32Array(stripPoints), 3));
  strip.setIndex(stripIndex);
  strip.instanceCount = graph.edges.length;
  const perEdge = (width) => new InstancedBufferAttribute(new Float32Array(graph.edges.length * width), width).setUsage(DynamicDrawUsage);
  const edgeData = { from: perEdge(3), bend: perEdge(3), to: perEdge(3), tone: perEdge(3), glow: perEdge(4), phase: perEdge(1) };
  Object.entries(edgeData).forEach(([name, attribute]) => strip.setAttribute(name, attribute));
  const bends = graph.edges.map((line, index) => {
    nodes[line.from].tone.clone().lerp(nodes[line.to].tone, 0.7).toArray(edgeData.tone.array, index * 3);
    edgeData.phase.array[index] = random();
    return new Vector3(random() - 0.5, random() - 0.5, random() - 0.5).multiplyScalar(0.5);
  });
  const edgeMaterial = new ShaderMaterial({ vertexShader: edge.vertex, fragmentShader: edge.fragment, uniforms, ...glowing, side: 2 });
  const edges = new Mesh(strip, edgeMaterial);
  edges.frustumCulled = false;
  world.add(edges);

  // Dust: two slow clouds, far stars, and large soft spots below
  const dustPoints = [];
  const dustTones = [];
  const dustSizes = [];
  const addDust = (place, color, bright, big) => {
    dustPoints.push(...place);
    dustTones.push(...new Color(color).multiplyScalar(bright).toArray());
    dustSizes.push(big);
  };
  for (const [x, y, z, lean] of [[-4.6, 0.9, -2.5, 0.5], [5, 1.7, -2, 0.35]]) {
    for (let i = 0; i < 1100; i++) {
      const around = random() * Math.PI * 2;
      const far = Math.sqrt(random()) * 2.3;
      addDust([x + Math.cos(around) * far, y + Math.sin(around) * far * lean + Math.cos(around) * far * 0.3 + (random() - 0.5) * 0.15, z + Math.sin(around) * far],
        random() < 0.6 ? 0x2f6fb5 : 0x5547b8, 0.2 + random() * 0.35, 0.022);
    }
  }
  for (let i = 0; i < 900; i++) addDust([(random() - 0.5) * 34, (random() - 0.5) * 20, -12 + random() * 16], random() < 0.5 ? 0x3c8fd0 : 0x6a5ae0, 0.15 + random() * 0.35, 0.026);
  for (let i = 0; i < 110; i++) addDust([(random() - 0.5) * 13, -4.6 + random() * 2.6, 1 + random() * 4], random() < 0.5 ? 0x1f5f9a : 0x3d3590, 0.03 + random() * 0.05, 0.16 + random() * 0.14);
  const dustShape = new BufferGeometry();
  dustShape.setAttribute('position', new BufferAttribute(new Float32Array(dustPoints), 3));
  dustShape.setAttribute('tone', new BufferAttribute(new Float32Array(dustTones), 3));
  dustShape.setAttribute('size', new BufferAttribute(new Float32Array(dustSizes), 1));
  const dustMaterial = new ShaderMaterial({ vertexShader: dust.vertex, fragmentShader: dust.fragment, uniforms, ...glowing });
  const dustCloud = new Points(dustShape, dustMaterial);
  dustCloud.frustumCulled = false;
  scene.add(dustCloud);

  // The blast
  const blast = { uPlace: { value: new Vector3() }, uAge: { value: 99 }, uSeed: { value: 0 }, uSize: { value: size }, uDim: uniforms.uDim };
  const SPARKS = 620;
  const sparkShape = new InstancedBufferGeometry();
  sparkShape.setAttribute('position', new BufferAttribute(new Float32Array([0, -1, 0, 0, 1, 0, 1, -1, 0, 1, 1, 0]), 3));
  sparkShape.setIndex([0, 1, 2, 2, 1, 3]);
  sparkShape.instanceCount = SPARKS;
  const sparkWays = [];
  const sparkKinds = [];
  for (let i = 0; i < SPARKS; i++) {
    const y = random() * 2 - 1;
    const around = random() * Math.PI * 2;
    const flat = Math.sqrt(1 - y * y);
    sparkWays.push(Math.cos(around) * flat, y, Math.sin(around) * flat);
    sparkKinds.push(2.5 + random() * 10, 0.6 + random() * 1.6, 1.3 + random() * 1.8);
  }
  sparkShape.setAttribute('way', new InstancedBufferAttribute(new Float32Array(sparkWays), 3));
  sparkShape.setAttribute('kind', new InstancedBufferAttribute(new Float32Array(sparkKinds), 3));
  const sparkMaterial = new ShaderMaterial({ vertexShader: sparks.vertex, fragmentShader: sparks.fragment, uniforms: blast, ...glowing, side: 2 });
  const sparkMesh = new Mesh(sparkShape, sparkMaterial);
  const fireMaterial = new ShaderMaterial({ vertexShader: fire.vertex, fragmentShader: fire.fragment, uniforms: blast, ...glowing, depthTest: false });
  const fireMesh = new Mesh(new PlaneGeometry(2, 2), fireMaterial);
  for (const mesh of [sparkMesh, fireMesh]) {
    mesh.frustumCulled = false;
    mesh.visible = false;
    world.add(mesh);
  }

  const composer = new EffectComposer(renderer, new WebGLRenderTarget(1, 1, { type: HalfFloatType, samples: 2 }));
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new Vector2(1, 1), 0.5, 0.5, 0.7);
  composer.addPass(bloom);
  const last = new ShaderPass(finish);
  last.uniforms.uPlace.value = new Vector2(0.5, 0.5);
  composer.addPass(last);

  let width = 1;
  let height = 1;
  let quality = Math.min(window.devicePixelRatio || 1, 1.5);
  let path = createPath(false);
  let scroll = window.scrollY;
  let time = 0;
  let blastAge = 99;
  let changed = -1;
  let hovered = -1;
  let nextBreak = FIRST_BREAK;
  let isStopped = false;
  let frame = 0;
  let before = 0;
  const pointer = new Vector2();
  const lean = new Vector2();
  const helper = new Object3D();
  const spot = new Vector3();
  const middle = new Vector3();
  const order = nodes.map((_, index) => index);

  const resize = () => {
    width = window.innerWidth;
    height = window.innerHeight;
    renderer.setPixelRatio(quality);
    renderer.setSize(width, height, false);
    composer.setPixelRatio(quality);
    composer.setSize(width, height);
    // The glow is soft, so half the pixels are enough for it.
    bloom.setSize((width * quality) / 2, (height * quality) / 2);
    size.set(width, height);
    camera.aspect = width / height;
    uniforms.uScale.value = height * quality * 1.35;
    last.uniforms.uRatio.value = width / height;
    path = createPath(width < 1024);
  };

  /** Where a file is on the screen, in pixels. */
  const onScreen = (index) => {
    spot.copy(nodes[index].place);
    world.localToWorld(spot).project(camera);
    return { x: (spot.x * 0.5 + 0.5) * width, y: (0.5 - spot.y * 0.5) * height, isInFront: spot.z < 1 };
  };

  const nearest = (x, y) => {
    let best = -1;
    let closest = 30;
    for (const index of order) {
      const place = onScreen(index);
      const distance = Math.hypot(place.x - x, place.y - y);
      if (place.isInFront && distance < closest) {
        closest = distance;
        best = index;
      }
    }
    return best;
  };

  const breakFile = (index, byVisitor) => {
    const steps = affectedBy(graph, index);
    nodes.forEach((node, other) => {
      node.hitAt = steps.has(other) ? FIRST_STEP + (steps.get(other) - 1) * STEP + random() * 0.14 + 0.12 : Infinity;
    });
    nodes[index].hitAt = 0;
    changed = index;
    blastAge = 0;
    blast.uSeed.value = random() * 40;
    blast.uPlace.value.copy(nodes[index].place);
    if (!isCalm) {
      for (const node of nodes) {
        const away = spot.copy(node.place).sub(nodes[index].place);
        const far = away.length();
        node.speed.addScaledVector(away.normalize(), 5.5 / (1 + far * far * 0.55));
      }
    }
    nextBreak = time + NEXT_BREAK;
    onChange({ name: graph.files[index].name, affected: steps.size, total: count, byVisitor });
  };

  /** Changes that reach many files come up more often: there is more to see. */
  const breakRandom = (byVisitor) => {
    let index = changed;
    for (let i = 0; i < 30; i++) {
      index = Math.floor(Math.random() * count);
      const place = onScreen(index);
      const isVisible = place.x > width * (width < 1024 ? 0.1 : 0.52) && place.x < width * 0.95 && place.y > height * 0.14 && place.y < height * 0.9;
      if (index !== changed && isVisible && affectedBy(graph, index).size > (Math.random() < 0.3 ? 0 : 8)) break;
    }
    breakFile(index, byVisitor);
  };

  const moveNodes = (view, step) => {
    for (let i = 0; i < count; i++) {
      const node = nodes[i];
      const { cluster, curtain, field } = node.file;
      const arrived = isCalm ? 1 : between(node.wait, INTRO - 0.9 + node.wait, time);
      const sway = isCalm ? 0 : 0.045 * (1 + view.curtain * 1.5);
      const part = (axis) => mix(node.start[axis], cluster[axis] * view.cluster + curtain[axis] * view.curtain + field[axis] * view.field, arrived);
      node.speed.addScaledVector(node.moved, -9 * step).multiplyScalar(Math.exp(-2.6 * step));
      node.moved.addScaledVector(node.speed, step);
      node.place.set(
        part(0) + Math.sin(time * 0.6 + node.phase) * sway,
        part(1) + Math.sin(time * 0.5 + node.phase * 2) * sway,
        part(2) + Math.cos(time * 0.55 + node.phase) * sway,
      ).add(node.moved);

      const since = blastAge - node.hitAt;
      const hot = since < 0 || isCalm ? 0 : clamp(1.35 * Math.exp(-since * 0.75)) * between(0, 0.12, since);
      const reached = since < 0 ? 0 : between(0, 0.3, since) * (1 - between(END - 1.2, END, blastAge));
      let grown = mix(0.25, 1, arrived);
      if (i === changed && !isCalm) grown *= blastAge < BACK ? 0.0001 : between(BACK, BACK + 0.9, blastAge);
      nodeState.setXYZW(i, hot, reached, mix(0.3, 1, arrived), i === hovered ? 1 : 0);
      helper.position.copy(node.place);
      helper.rotation.set(node.tilt, node.phase + time * (isCalm ? 0 : 0.25), node.tilt * 0.6);
      helper.scale.setScalar(node.size * grown * (1 + hot * 0.45 + (i === hovered ? 0.35 : 0)));
      helper.updateMatrix();
      crystals.setMatrixAt(i, helper.matrix);
    }
    crystals.instanceMatrix.needsUpdate = true;
    nodeState.needsUpdate = true;
  };

  const moveEdges = (view) => {
    const shown = isCalm ? 1 : between(1, INTRO, time);
    for (let i = 0; i < graph.edges.length; i++) {
      const from = nodes[graph.edges[i].from];
      const to = nodes[graph.edges[i].to];
      const long = from.place.distanceTo(to.place);
      middle.addVectors(from.place, to.place).multiplyScalar(0.5);
      middle.multiplyScalar(1 + 0.07 * view.cluster).addScaledVector(bends[i], Math.min(long, 3) * 0.42);
      from.place.toArray(edgeData.from.array, i * 3);
      middle.toArray(edgeData.bend.array, i * 3);
      to.place.toArray(edgeData.to.array, i * 3);

      let head = -1;
      let hot = 0;
      let reached = 0;
      const start = from.hitAt;
      const isHit = start < Infinity && to.hitAt < Infinity;
      if (isHit && blastAge > start) {
        const arrival = Math.max(to.hitAt, start + 0.25);
        head = isCalm ? 1 : clamp((blastAge - start) / (arrival - start));
        hot = isCalm ? 0 : Math.exp(-Math.max(blastAge - arrival, 0) * 0.95);
        reached = 1 - between(END - 1.2, END, blastAge);
      }
      // Long connections would cover the picture when the files are far apart.
      const quiet = 1 - view.field * clamp((long - 4) / 7) * 0.75;
      edgeData.glow.setXYZW(i, head, hot * reached, reached, shown * mix(1, quiet, 1 - hot));
    }
    for (const name of ['from', 'bend', 'to', 'glow']) edgeData[name].needsUpdate = true;
  };

  const moveBlast = () => {
    const isBurning = !isCalm && blastAge < 4;
    sparkMesh.visible = isBurning;
    fireMesh.visible = isBurning;
    splinterMesh.visible = isBurning;
    blast.uAge.value = blastAge;
    last.uniforms.uAge.value = isCalm ? 99 : blastAge;
    if (!isBurning) return;
    spot.copy(blast.uPlace.value);
    world.localToWorld(spot).project(camera);
    last.uniforms.uPlace.value.set(spot.x * 0.5 + 0.5, spot.y * 0.5 + 0.5);
    splinters.forEach((piece, i) => {
      helper.position.copy(blast.uPlace.value).addScaledVector(piece.way, (1 - Math.exp(-1.5 * blastAge)) / 1.5);
      helper.position.y -= blastAge * blastAge * 0.12;
      helper.rotation.set(piece.spin.x * blastAge, piece.spin.y * blastAge, piece.spin.z * blastAge);
      helper.scale.setScalar(piece.size * (1 - between(2, 4, blastAge)));
      helper.updateMatrix();
      splinterMesh.setMatrixAt(i, helper.matrix);
      splinterState.setXYZW(i, Math.exp(-blastAge * 2.5), 0, 1.3, 0);
    });
    splinterMesh.instanceMatrix.needsUpdate = true;
    splinterState.needsUpdate = true;
  };

  const moveLabel = () => {
    const named = hovered >= 0 ? hovered : blastAge < 3.4 ? changed : -1;
    const isInPicture = named >= 0 && window.scrollY < height * 0.7;
    label.style.opacity = isInPicture ? 1 : 0;
    if (!isInPicture) return;
    const place = onScreen(named);
    label.textContent = graph.files[named].name;
    label.style.transform = `translate(${Math.round(clamp(place.x + 12, 0, width - 170))}px, ${Math.round(place.y - 10)}px)`;
  };

  const draw = (step) => {
    time += step;
    blastAge += step;
    scroll = isCalm ? window.scrollY : mix(window.scrollY, scroll, Math.exp(-7 * step));
    const view = lookAt(path, scroll);
    lean.lerp(pointer, 1 - Math.exp(-3 * step));
    const shake = isCalm ? 0 : Math.exp(-blastAge * 4) * 0.11;
    camera.position.set(lean.x * 0.55 + Math.sin(blastAge * 61) * shake, -lean.y * 0.4 + Math.cos(blastAge * 53) * shake, view.far);
    camera.lookAt(lean.x * 0.15, 0, view.far - 14);
    camera.setViewOffset(width, height, -view.side * width, view.up * height, width, height);
    world.rotation.y = (isCalm ? 0.4 : 0.4 + time * 0.045) * view.cluster;
    world.rotation.x = 0.12 * view.cluster;
    scene.updateMatrixWorld();
    camera.updateMatrixWorld();
    uniforms.uTime.value = isCalm ? 0 : time;
    uniforms.uDim.value = view.dim;
    uniforms.uLines.value = mix(0.45, 1, view.cluster);
    uniforms.uFog.value = view.far - view.cluster * 1.2;

    moveNodes(view, step);
    moveEdges(view);
    moveBlast();
    moveLabel();
    composer.render();
  };

  // A device that can't keep up gets fewer pixels, then no glow.
  let slow = 0;
  const watchSpeed = (step) => {
    slow = clamp(slow + (step > 0.034 ? 1 : -0.5), 0, 50);
    if (slow < 50) return;
    slow = 0;
    if (quality > 0.75) {
      quality = Math.max(quality * 0.7, 0.7);
      resize();
    } else {
      bloom.enabled = false;
    }
  };

  const loop = (now) => {
    frame = requestAnimationFrame(loop);
    const passed = (now - before) / 1000;
    before = now;
    const step = Math.min(passed, 0.05);
    if (passed < 0.5 && time > 1.5) watchSpeed(passed);
    if (!isCalm && time > nextBreak && hovered < 0 && window.scrollY < height * 0.5) breakRandom(false);
    draw(step);
  };
  const start = () => {
    cancelAnimationFrame(frame);
    if (isStopped || document.hidden) return;
    before = performance.now();
    frame = requestAnimationFrame(loop);
  };
  const point = (event) => pointer.set((event.clientX / window.innerWidth) * 2 - 1, (event.clientY / window.innerHeight) * 2 - 1);

  const sizes = new ResizeObserver(() => { path = createPath(width < 1024); });
  sizes.observe(document.documentElement);
  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', start);
  if (!isCalm) window.addEventListener('pointermove', point, { passive: true });
  resize();
  start();

  return {
    breakRandom: () => breakRandom(true),
    /** Breaks the file at this place of the window, if there is one. */
    breakAt(x, y) {
      const index = nearest(x, y);
      if (index >= 0) breakFile(index, true);
    },
    /** Shows the name of the file at this place. Returns whether there is one. */
    hover(x, y) {
      hovered = nearest(x, y);
      return hovered >= 0;
    },
    leave() {
      hovered = -1;
    },
    dispose() {
      isStopped = true;
      cancelAnimationFrame(frame);
      sizes.disconnect();
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', start);
      window.removeEventListener('pointermove', point);
      scene.traverse((object) => {
        object.geometry?.dispose();
        object.material?.dispose();
      });
      bloom.dispose();
      last.dispose();
      composer.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
