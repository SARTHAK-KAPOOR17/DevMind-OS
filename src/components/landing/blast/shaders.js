/** The drawing programs of the 3D picture. Colours above 1 are meant to glow. */

const NOISE = /* glsl */ `
  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3. - 2. * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
  }
  float clouds(vec2 p) {
    float sum = 0., part = .5;
    for (int i = 0; i < 5; i++) { sum += part * noise(p); p = p * 2.03 + 11.7; part *= .5; }
    return sum;
  }`;

/** state: x = hot, y = reached by the change, z = brightness, w = pointed at. */
export const crystal = {
  vertex: /* glsl */ `
    attribute vec3 tone;
    attribute vec4 state;
    varying vec3 vTone;
    varying vec4 vState;
    varying vec3 vView;
    void main() {
      vTone = tone;
      vState = state;
      vec4 view = modelViewMatrix * instanceMatrix * vec4(position, 1.);
      vView = view.xyz;
      gl_Position = projectionMatrix * view;
    }`,
  fragment: /* glsl */ `
    uniform float uDim;
    uniform float uFog;
    varying vec3 vTone;
    varying vec4 vState;
    varying vec3 vView;
    void main() {
      vec3 normal = normalize(cross(dFdx(vView), dFdy(vView)));
      vec3 eye = normalize(-vView);
      float key = max(dot(normal, normalize(vec3(-.45, .8, .5))), 0.);
      float fill = max(dot(normal, normalize(vec3(.8, -.2, .45))), 0.);
      float glint = pow(max(dot(reflect(-eye, normal), normalize(vec3(-.3, .75, .6))), 0.), 14.);
      float rim = pow(1. - max(dot(normal, eye), 0.), 2.5);
      vec3 tone = mix(vTone, vec3(1., .38, .5), vState.y);
      vec3 color = tone * (.2 + key * .72 + fill * .3) + mix(tone, vec3(1.), .75) * glint * 1.25 + tone * rim * .5;
      color += tone * vState.w * .9;
      color = mix(color, vec3(3.4, 2., 1.05), clamp(vState.x, 0., 1.));
      float fog = exp(-max(-vView.z - uFog, 0.) * .13);
      gl_FragColor = vec4(color * fog * uDim * vState.z, 1.);
    }`,
};

/** glow: x = how far the blast has come, y = hot, z = reached by the change, w = brightness. */
export const edge = {
  vertex: /* glsl */ `
    attribute vec3 from;
    attribute vec3 bend;
    attribute vec3 to;
    attribute vec3 tone;
    attribute vec4 glow;
    attribute float phase;
    uniform vec2 uSize;
    varying vec3 vTone;
    varying vec4 vGlow;
    varying float vAlong;
    varying float vAcross;
    varying float vPhase;
    varying float vDepth;
    vec3 curve(float t) { return mix(mix(from, bend, t), mix(bend, to, t), t); }
    void main() {
      float t = position.x;
      vec4 here = modelViewMatrix * vec4(curve(t), 1.);
      vec4 next = modelViewMatrix * vec4(curve(t + .02), 1.);
      here.z = min(here.z, -.2);
      next.z = min(next.z, -.2);
      vec4 clip = projectionMatrix * here;
      vec4 ahead = projectionMatrix * next;
      vec2 way = (ahead.xy / ahead.w - clip.xy / clip.w) * uSize;
      way = length(way) > .0001 ? normalize(way) : vec2(1., 0.);
      float hot = glow.y * step(t, glow.x + .02);
      float wide = 1.3 + hot * 5. + glow.z * 1.4;
      clip.xy += vec2(-way.y, way.x) * position.y * wide / uSize * clip.w;
      gl_Position = clip;
      vTone = tone;
      vGlow = glow;
      vAlong = t;
      vAcross = position.y;
      vPhase = phase;
      vDepth = -here.z;
    }`,
  fragment: /* glsl */ `
    uniform float uTime;
    uniform float uDim;
    uniform float uFog;
    uniform float uLines;
    varying vec3 vTone;
    varying vec4 vGlow;
    varying float vAlong;
    varying float vAcross;
    varying float vPhase;
    varying float vDepth;
    void main() {
      float reached = step(vAlong, vGlow.x);
      float soft = 1. - vAcross * vAcross;
      float spot = fract(uTime * .22 + vPhase) * 1.6;
      float spark = smoothstep(.05, 0., abs(vAlong - spot));
      vec3 color = vTone * (.34 + spark * 2.) * uLines;
      color = mix(color, vec3(1.1, .42, .5), vGlow.z * reached * .85);
      color += vec3(3.2, 1.45, .6) * vGlow.y * reached * soft;
      float fog = exp(-max(vDepth - uFog, 0.) * .13) * smoothstep(.3, 1.6, vDepth);
      gl_FragColor = vec4(color * fog * uDim * vGlow.w * (.35 + .65 * soft), 1.);
    }`,
};

export const dust = {
  vertex: /* glsl */ `
    attribute vec3 tone;
    attribute float size;
    uniform float uTime;
    uniform float uScale;
    varying vec3 vTone;
    varying float vSoft;
    void main() {
      vec3 place = position;
      place.y += sin(uTime * .2 + position.x * 3.) * .06;
      vec4 view = modelViewMatrix * vec4(place, 1.);
      gl_Position = projectionMatrix * view;
      gl_PointSize = clamp(size * uScale / max(-view.z, .5), 1., 60.);
      vTone = tone;
      vSoft = smoothstep(6., 30., gl_PointSize);
    }`,
  fragment: /* glsl */ `
    uniform float uDim;
    varying vec3 vTone;
    varying float vSoft;
    void main() {
      float r = length(gl_PointCoord - .5) * 2.;
      if (r > 1.) discard;
      gl_FragColor = vec4(vTone * uDim * mix(1. - r, (1. - smoothstep(.85, 1., r)) * .5, vSoft), 1.);
    }`,
};

export const sparks = {
  vertex: /* glsl */ `
    attribute vec3 way;
    attribute vec3 kind;
    uniform vec3 uPlace;
    uniform float uAge;
    uniform vec2 uSize;
    varying float vLife;
    varying vec2 vPoint;
    vec3 at(float t) { return uPlace + way * kind.x * (1. - exp(-2.1 * t)) / 2.1 + vec3(0., -.22 * t * t, 0.); }
    void main() {
      float tail = max(uAge - .05 - .09 * exp(-uAge * 2.5), 0.);
      vec4 head = projectionMatrix * modelViewMatrix * vec4(at(uAge), 1.);
      vec4 back = projectionMatrix * modelViewMatrix * vec4(at(tail), 1.);
      vec2 line = (head.xy / head.w - back.xy / back.w) * uSize;
      line = length(line) > .0001 ? normalize(line) : vec2(0., 1.);
      vec4 clip = mix(back, head, position.x);
      clip.xy += vec2(-line.y, line.x) * position.y * kind.z / uSize * clip.w;
      vLife = uAge / kind.y;
      vPoint = position.xy;
      gl_Position = vLife < 1. ? clip : vec4(2., 2., 2., 1.);
    }`,
  fragment: /* glsl */ `
    uniform float uDim;
    varying float vLife;
    varying vec2 vPoint;
    void main() {
      vec3 color = uDim * mix(vec3(3.6, 1.9, .7), vec3(2.4, .62, .16), smoothstep(0., .45, vLife));
      float shape = (1. - vPoint.y * vPoint.y) * (.25 + .75 * vPoint.x);
      gl_FragColor = vec4(color * shape * (1. - vLife) * (1. - vLife), 1.);
    }`,
};

export const fire = {
  vertex: /* glsl */ `
    uniform vec3 uPlace;
    varying vec2 vPoint;
    void main() {
      vPoint = position.xy;
      vec4 view = modelViewMatrix * vec4(uPlace, 1.);
      view.xy += position.xy * 5.;
      gl_Position = projectionMatrix * view;
    }`,
  fragment: /* glsl */ `
    uniform float uAge;
    uniform float uSeed;
    uniform float uDim;
    varying vec2 vPoint;
    ${NOISE}
    void main() {
      float r = length(vPoint);
      if (r > 1.) discard;
      float edge = 1. - smoothstep(.7, 1., r);
      float flash = exp(-uAge * 5.5) * 1.9 * exp(-r * r * 30. / (.25 + uAge * 1.2));
      vec3 color = vec3(1., .58, .24) * flash;
      float size = .27 * (1. - exp(-uAge * 5.)) + uAge * .02;
      vec2 swirl = vPoint * 7. + uSeed + vec2(sin(vPoint.y * 9. + uAge), cos(vPoint.x * 8. - uAge)) * .5;
      float smoke = clouds(swirl - vPoint * uAge * 1.5);
      float ball = 1. - smoothstep(size * .7, size, r + (smoke - .5) * .16);
      float eaten = smoothstep(.2 + uAge * .13, .42 + uAge * .13, smoke);
      vec3 ember = mix(vec3(1.25, .2, .12), vec3(1.7, .72, .26), exp(-uAge * 1.3) * (.4 + smoke)) * (.35 + smoke * 1.1);
      color += ember * ball * eaten * smoothstep(0., .12, uAge) * exp(-uAge * .5);
      color += vec3(.36, .13, .04) * exp(-r * 4.2) * exp(-uAge * 1.);
      gl_FragColor = vec4(color * edge * uDim, 1.);
    }`,
};

/** The last step: the wave of the blast, darker corners, and colours that fit the screen. */
export const finish = {
  uniforms: {
    tDiffuse: { value: null },
    uPlace: { value: null },
    uAge: { value: 99 },
    uRatio: { value: 1 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4(position, 1.); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uPlace;
    uniform float uAge;
    uniform float uRatio;
    varying vec2 vUv;
    ${NOISE}
    vec3 film(vec3 x) { return clamp((x * (2.51 * x + .03)) / (x * (2.43 * x + .59) + .14), 0., 1.); }
    void main() {
      vec2 away = (vUv - uPlace) * vec2(uRatio, 1.);
      float r = length(away);
      vec2 out2 = r > .0001 ? away / r : vec2(0.);
      float power = exp(-uAge * 2.6) * step(uAge, 2.5);
      float ring = exp(-pow((r - uAge * .62) / .1, 2.));
      float facet = floor((atan(away.y, away.x) + 3.1416) * 5.5);
      float glass = smoothstep(.45, .9, hash(vec2(facet, floor(r * 7. + facet * .37)))) * smoothstep(uAge * .62 + .05, uAge * .62 - .06, r);
      vec2 push = out2 * (ring * .035 + glass * .075) * power;
      push.x /= uRatio;
      vec3 color = vec3(
        texture2D(tDiffuse, vUv - push * .72).r,
        texture2D(tDiffuse, vUv - push).g,
        texture2D(tDiffuse, vUv - push * 1.3).b);
      vec2 corner = vUv - .5;
      color *= 1. - dot(corner, corner) * .9;
      color = pow(film(color * .92), vec3(1. / 2.2));
      color += (hash(vUv * 917.) - .5) / 255.;
      gl_FragColor = vec4(color, 1.);
    }`,
};
