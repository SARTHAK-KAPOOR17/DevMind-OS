/**
 * The made-up project behind the picture on the landing page: 208 files and what they import.
 * It is the same on every visit. What breaks when a file changes is worked out from the imports.
 */

const MODULES = [
  'auth', 'user', 'order', 'invoice', 'message', 'report', 'comment', 'project', 'search', 'billing',
  'team', 'upload', 'payment', 'product', 'review', 'session', 'webhook', 'setting', 'calendar', 'export',
];
const SHARED = ['http.js', 'logger.js', 'config.js', 'database.js', 'cache.js', 'events.js', 'validate.js', 'errors.js'];

/** Distance from the middle, and sideways direction, of each kind of file within its module. */
const KINDS = {
  model: { far: 1.15, turn: -0.5 },
  repository: { far: 1.65, turn: -0.42 },
  service: { far: 2.2, turn: -0.3 },
  controller: { far: 3, turn: -0.24 },
  routes: { far: 3.8, turn: -0.12 },
  hook: { far: 1.45, turn: 0.5 },
  card: { far: 2.45, turn: 0.44 },
  form: { far: 2.1, turn: 0.28 },
  list: { far: 2.9, turn: 0.26 },
  page: { far: 3.7, turn: 0.12 },
};

/** Random numbers that are the same every time. */
export function createRandom(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const capital = (word) => word[0].toUpperCase() + word.slice(1);

function createFiles(random) {
  const files = [];
  const add = (name, module, kind, imports) => files.push({ name, module, kind, imports }) - 1;
  const shared = Object.fromEntries(SHARED.map((name) => [name.split('.')[0], add(name, -1, 'shared', [])]));
  files[shared.database].imports.push(shared.config);
  files[shared.logger].imports.push(shared.config);

  const services = [];
  MODULES.forEach((name, module) => {
    const Name = capital(name);
    const model = add(`${name}.model.js`, module, 'model', [shared.database]);
    const repository = add(`${name}.repository.js`, module, 'repository', [model]);
    const service = add(`${name}.service.js`, module, 'service', [repository, shared.logger]);
    if (services.length > 0 && random() < 0.55) files[service].imports.push(services[Math.floor(random() * services.length)]);
    if (random() < 0.4) files[service].imports.push(random() < 0.5 ? shared.cache : shared.events);
    services.push(service);
    const controller = add(`${name}.controller.js`, module, 'controller', [service, random() < 0.5 ? shared.validate : shared.errors]);
    add(`${name}.routes.js`, module, 'routes', [controller]);
    const hook = add(`use${Name}.js`, module, 'hook', [shared.http]);
    const card = add(`${Name}Card.jsx`, module, 'card', []);
    const form = add(`${Name}Form.jsx`, module, 'form', [hook]);
    const list = add(`${Name}List.jsx`, module, 'list', [hook, card]);
    add(`${Name}Page.jsx`, module, 'page', [list, form]);
  });
  return files;
}

/** An even spread of directions over a ball. */
function direction(index, count) {
  const y = 1 - ((index + 0.5) / count) * 2;
  const around = index * Math.PI * (3 - Math.sqrt(5));
  const flat = Math.sqrt(1 - y * y);
  return [Math.cos(around) * flat, y, Math.sin(around) * flat];
}

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v) => {
  const length = Math.hypot(...v) || 1;
  return v.map((value) => value / length);
};

/** Around its shared files, with one arm for each module. */
function placeInCluster(file, index, random) {
  if (file.kind === 'shared') return direction(index, SHARED.length).map((value) => value * 0.62);
  const out = direction(file.module, MODULES.length);
  const side = unit(cross(out, Math.abs(out[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0]));
  const { far, turn } = KINDS[file.kind];
  const aim = unit(out.map((value, axis) => value + side[axis] * turn * 1.3 + (random() - 0.5) * 0.42));
  const long = 0.78 + ((file.module * 7) % 11) * 0.042;
  const distance = far * long * (0.88 + random() * 0.3);
  return aim.map((value) => value * distance);
}

/** Hanging in strings, like a curtain. */
function placeInCurtain(file, index, random) {
  const order = ['model', 'repository', 'service', 'controller', 'routes', 'hook', 'card', 'form', 'list', 'page'];
  if (file.kind === 'shared') return [(index - 3.5) * 0.9, 4.1 + random() * 0.5, (random() - 0.5) * 2];
  const step = order.indexOf(file.kind);
  const isScreen = step >= 5;
  const column = (file.module - (MODULES.length - 1) / 2) * 0.46 + (isScreen ? 0.2 : 0);
  return [column + (random() - 0.5) * 0.1, 3.3 - (step % 5) * 1.35 - random() * 0.9, isScreen ? 1.1 : -1.1];
}

/** Far apart, so that the camera can fly through. */
function placeInField(random) {
  return [(random() - 0.5) * 17, (random() - 0.5) * 9, -11 + random() * 17];
}

export function createGraph(seed = 17) {
  const random = createRandom(seed);
  const files = createFiles(random);
  files.forEach((file, index) => {
    file.cluster = placeInCluster(file, index, random);
    file.curtain = placeInCurtain(file, index, random);
    file.field = placeInField(random);
  });

  const usedBy = files.map(() => []);
  const edges = [];
  files.forEach((file, index) => {
    file.imports.forEach((imported) => {
      usedBy[imported].push(index);
      edges.push({ from: imported, to: index });
    });
  });
  return { files, edges, usedBy };
}

/**
 * Every file that a change reaches, with the number of steps to get there.
 * The changed file itself is not part of the result.
 */
export function affectedBy(graph, changed) {
  const steps = new Map([[changed, 0]]);
  const queue = [changed];
  for (const file of queue) {
    for (const user of graph.usedBy[file]) {
      if (steps.has(user)) continue;
      steps.set(user, steps.get(file) + 1);
      queue.push(user);
    }
  }
  steps.delete(changed);
  return steps;
}
