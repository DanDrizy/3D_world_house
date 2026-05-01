import { useEffect, useRef } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { RGBELoader } from "three/examples/jsm/loaders/RGBELoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";

interface SceneRefs {
  renderer: THREE.WebGLRenderer | null;
  scene: THREE.Scene | null;
  camera: THREE.PerspectiveCamera | null;
  envMap: THREE.Texture | null;
  ambientLight: THREE.AmbientLight | null;
  sunLight: THREE.DirectionalLight | null;
  moonLight: THREE.DirectionalLight | null;
  nightSphere: THREE.Mesh | null;
  daySky: THREE.Mesh | null;
  frameId: number;
  // ── Light placement ──────────────────────────────────────────────
  gltfLoader: GLTFLoader | null;
  placedLights: PlacedLight[];
}

interface PlacedLight {
  model: THREE.Object3D;
  pointLight: THREE.PointLight;
}

// ─────────────────────────────────────────────────────────────────
// TWEAK THESE VALUES
// ─────────────────────────────────────────────────────────────────
const MODEL_Y_OFFSET = 0;
const FALLBACK_CAM = { xFactor: 0, yFactor: 0.15, zFactor: 1.8 };

// Character / physics constants
const PLAYER_HEIGHT = 1.75;
const PLAYER_RADIUS = 0.35;
const PLAYER_SPEED = 4.0;
const PLAYER_SPRINT = 8.0;
const GRAVITY = -20;
const JUMP_SPEED = 7;
const MAX_STEP_HEIGHT = 0.55;
const GROUND_SNAP_DIST = 0.25;
const SLOPE_LIMIT = 50;

// Light placement constants
const PLACED_LIGHT_COLOR = 0xffcc66;
const PLACED_LIGHT_INTENSITY = 8.0;
const PLACED_LIGHT_DISTANCE = 12.0;
const PLACED_LIGHT_Y_OFFSET = 0.05; // raise model slightly above ground
const PLACED_LIGHT_SCALE = 1.0;

const BODY_OFFSET = new THREE.Vector3(0, -1.65, 0.15);
const BODY_YAW_LERP = 0.18;
const BODY_SCALE = 1.0;

// ─────────────────────────────────────────────────────────────────

const skyVertShader = `
varying vec3 vWorldPos;
void main() {
  vec4 worldPos = modelMatrix * vec4(position, 1.0);
  vWorldPos = worldPos.xyz;
  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;
const skyFragShader = `
uniform vec3 topColor;
uniform vec3 bottomColor;
uniform float offset;
uniform float exponent;
varying vec3 vWorldPos;
void main() {
  float h = normalize(vWorldPos + offset).y;
  gl_FragColor = vec4(mix(bottomColor, topColor, max(pow(max(h, 0.0), exponent), 0.0)), 1.0);
}
`;
const nightSkyVert = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const nightSkyFrag = `
varying vec2 vUv;
uniform float opacity;
float hash(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}
void main() {
  vec2 uv = vUv * 200.0;
  vec2 id = floor(uv);
  vec2 gv = fract(uv) - 0.5;
  float star = 0.0;
  float h = hash(id);
  if (h > 0.96) {
    float size = (h - 0.96) / 0.04;
    float twinkle = sin(h * 100.0) * 0.5 + 0.5;
    star = smoothstep(0.05, 0.0, length(gv)) * size * (0.5 + 0.5 * twinkle);
  }
  vec3 nightColor = mix(vec3(0.0, 0.01, 0.05), vec3(0.01, 0.02, 0.08), vUv.y);
  gl_FragColor = vec4(nightColor + vec3(star), opacity);
}
`;

interface CharacterState {
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  onGround: boolean;
  model: THREE.Object3D | null;
  collidables: THREE.Mesh[];
  groundRay: THREE.Raycaster;
  wallRay: THREE.Raycaster;
  mixer: THREE.AnimationMixer | null;
  actions: Record<string, THREE.AnimationAction>;
  currentAction: string;
  bodyYaw: number;
}

function moveAndSlide(
  char: CharacterState,
  delta: THREE.Vector3,
  groundY: number,
): THREE.Vector3 {
  const origin = char.position.clone();
  let desired = origin.clone().add(delta);

  const horizontalDelta = new THREE.Vector3(delta.x, 0, delta.z);
  const hLen = horizontalDelta.length();

  if (hLen > 0.0001 && char.collidables.length > 0) {
    const castY = origin.y + MAX_STEP_HEIGHT + 0.1;
    const baseDir = horizontalDelta.clone().normalize();
    const angles = [0, Math.PI / 6, -Math.PI / 6];
    const castDist = PLAYER_RADIUS + hLen + 0.1;

    let bestNormal: THREE.Vector3 | null = null;
    let bestDist = Infinity;

    for (const ang of angles) {
      const dir = baseDir
        .clone()
        .applyAxisAngle(new THREE.Vector3(0, 1, 0), ang);
      const ray = new THREE.Raycaster(
        new THREE.Vector3(origin.x, castY, origin.z),
        dir,
        0,
        castDist,
      );
      const hits = ray.intersectObjects(char.collidables, true);
      if (hits.length > 0 && hits[0].distance < bestDist) {
        bestDist = hits[0].distance;
        bestNormal = hits[0]
          .face!.normal.clone()
          .transformDirection(hits[0].object.matrixWorld);
      }
    }

    if (bestNormal && bestDist < PLAYER_RADIUS + hLen) {
      const wallNormal2D = bestNormal.clone().setY(0).normalize();
      const penetration = PLAYER_RADIUS - (bestDist - hLen);
      const dot = delta.dot(wallNormal2D);
      if (dot < 0) {
        desired = origin
          .clone()
          .add(delta.clone().sub(wallNormal2D.clone().multiplyScalar(dot)));
        desired.addScaledVector(wallNormal2D, Math.max(penetration, 0));
      }
    }
  }

  const castOrigin = new THREE.Vector3(
    desired.x,
    origin.y + MAX_STEP_HEIGHT + 0.2,
    desired.z,
  );
  const castDown = new THREE.Vector3(0, -1, 0);
  const castFar = MAX_STEP_HEIGHT + 0.2 + GROUND_SNAP_DIST + 1.0;
  const ray = new THREE.Raycaster(castOrigin, castDown, 0, castFar);
  const hits = ray.intersectObjects(char.collidables, true);

  let stepY = 0;
  for (const hit of hits) {
    const normal = hit
      .face!.normal.clone()
      .transformDirection(hit.object.matrixWorld);
    const slopeAngle = THREE.MathUtils.radToDeg(
      Math.acos(
        Math.max(-1, Math.min(1, normal.dot(new THREE.Vector3(0, 1, 0)))),
      ),
    );
    if (slopeAngle > SLOPE_LIMIT) continue;
    const surfaceY = hit.point.y;
    const stepUp = surfaceY - origin.y;
    if (stepUp <= MAX_STEP_HEIGHT + 0.02) {
      stepY = Math.max(stepY, surfaceY);
    }
  }

  desired.y = stepY;
  return desired.clone().sub(origin);
}

function getGroundHeight(
  char: CharacterState,
  pos: THREE.Vector3,
  extraUp = 0.3,
): number {
  const ray = new THREE.Raycaster(
    new THREE.Vector3(pos.x, pos.y + extraUp, pos.z),
    new THREE.Vector3(0, -1, 0),
    0,
    extraUp + GROUND_SNAP_DIST + 2,
  );
  const hits = ray.intersectObjects(char.collidables, false);
  let best = 0;
  for (const h of hits) {
    const angle = Math.acos(
      Math.abs(
        h
          .face!.normal.clone()
          .transformDirection(h.object.matrixWorld)
          .dot(new THREE.Vector3(0, 1, 0)),
      ),
    );
    if (THREE.MathUtils.radToDeg(angle) < SLOPE_LIMIT) {
      best = Math.max(best, h.point.y);
    }
  }
  return best;
}

function playAction(char: CharacterState, name: string) {
  if (char.currentAction === name) return;
  const prev = char.actions[char.currentAction];
  const next = char.actions[name];
  if (!next) return;
  if (prev) prev.fadeOut(0.2);
  next.reset().fadeIn(0.2).play();
  char.currentAction = name;
}

function findAction(
  actions: Record<string, THREE.AnimationAction>,
  names: string[],
): string | null {
  for (const n of names) {
    if (actions[n]) return n;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────
// Place a light at a world position
// ─────────────────────────────────────────────────────────────────
function placeLightAtPosition(
  worldPos: THREE.Vector3,
  scene: THREE.Scene,
  gltfLoader: GLTFLoader,
  placedLights: PlacedLight[],
) {
  // Point light
  const pointLight = new THREE.PointLight(
    PLACED_LIGHT_COLOR,
    PLACED_LIGHT_INTENSITY,
    PLACED_LIGHT_DISTANCE,
  );
  pointLight.position.copy(worldPos);
  pointLight.position.y += 0.5; // slightly above model base
  pointLight.castShadow = true;
  pointLight.shadow.mapSize.set(512, 512);
  scene.add(pointLight);

  // Glow sprite as fallback (shows even if Light.glb fails)
  const spriteMat = new THREE.SpriteMaterial({
    color: PLACED_LIGHT_COLOR,
    transparent: true,
    opacity: 0.7,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(spriteMat);
  sprite.scale.set(0.4, 0.4, 0.4);
  sprite.position.copy(worldPos);
  sprite.position.y += 0.5;
  scene.add(sprite);

  // Load Light.glb model
  gltfLoader.load(
    "/Light.glb",
    (gltf) => {
      const model = gltf.scene;
      model.scale.setScalar(PLACED_LIGHT_SCALE);
      model.position.copy(worldPos);
      model.position.y += PLACED_LIGHT_Y_OFFSET;

      model.traverse((node) => {
        const mesh = node as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.castShadow = true;
          mesh.receiveShadow = true;
        }
      });

      scene.add(model);

      // Remove fallback sprite now that model is loaded
      scene.remove(sprite);
      spriteMat.dispose();

      placedLights.push({ model, pointLight });
    },
    undefined,
    (_err) => {
      // Light.glb failed — keep the sprite as visual marker
      console.warn("Light.glb failed to load, using sprite fallback");

      // Create a simple cone+sphere stand-in
      const group = new THREE.Group();
      const sphereGeo = new THREE.SphereGeometry(0.12, 16, 16);
      const sphereMat = new THREE.MeshStandardMaterial({
        color: PLACED_LIGHT_COLOR,
        emissive: new THREE.Color(PLACED_LIGHT_COLOR),
        emissiveIntensity: 1.5,
      });
      const bulb = new THREE.Mesh(sphereGeo, sphereMat);
      bulb.position.y = 0.3;
      const poleGeo = new THREE.CylinderGeometry(0.02, 0.02, 0.3, 8);
      const poleMat = new THREE.MeshStandardMaterial({ color: 0x888888 });
      const pole = new THREE.Mesh(poleGeo, poleMat);
      pole.position.y = 0.15;
      group.add(pole, bulb);
      group.position.copy(worldPos);
      group.position.y += PLACED_LIGHT_Y_OFFSET;
      scene.add(group);
      scene.remove(sprite);
      spriteMat.dispose();

      placedLights.push({ model: group, pointLight });
    },
  );
}

// ─────────────────────────────────────────────────────────────────
// Convert canvas drop coordinates → world position on ground
// ─────────────────────────────────────────────────────────────────
function screenToWorldGround(
  clientX: number,
  clientY: number,
  canvas: HTMLCanvasElement,
  camera: THREE.PerspectiveCamera,
  scene: THREE.Scene,
): THREE.Vector3 | null {
  const rect = canvas.getBoundingClientRect();
  const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
  const ndcY = -((clientY - rect.top) / rect.height) * 2 + 1;

  const raycaster = new THREE.Raycaster();
  raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), camera);

  // First try to hit any scene geometry (ground, floor meshes, etc.)
  const allMeshes: THREE.Mesh[] = [];
  scene.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (mesh.isMesh) allMeshes.push(mesh);
  });

  const hits = raycaster.intersectObjects(allMeshes, true);

  // Filter hits that are approximately horizontal surfaces (normals pointing up)
  for (const hit of hits) {
    if (!hit.face) continue;
    const worldNormal = hit.face.normal
      .clone()
      .transformDirection(hit.object.matrixWorld);
    // Accept surfaces whose normal has significant upward component
    if (worldNormal.y > 0.5) {
      return hit.point.clone();
    }
  }

  // Fallback: intersect with y=0 plane
  const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const target = new THREE.Vector3();
  raycaster.ray.intersectPlane(groundPlane, target);
  return target.y === 0 ? target : null;
}

// ─────────────────────────────────────────────────────────────────
// Main hook — now also returns a `dropLight` function for the UI
// ─────────────────────────────────────────────────────────────────
export function useThreeScene(
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  dayNightValue: number,
) {
  const refs = useRef<SceneRefs>({
    renderer: null,
    scene: null,
    camera: null,
    envMap: null,
    ambientLight: null,
    sunLight: null,
    moonLight: null,
    nightSphere: null,
    daySky: null,
    frameId: 0,
    gltfLoader: null,
    placedLights: [],
  });
  const dayNightRef = useRef(dayNightValue);

  useEffect(() => {
    dayNightRef.current = dayNightValue;
    applyDayNight(refs.current, dayNightValue);
  }, [dayNightValue]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    // ── Renderer ──────────────────────────────────────────────────
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(canvas.clientWidth, canvas.clientHeight);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    refs.current.renderer = renderer;

    // ── Scene ─────────────────────────────────────────────────────
    const scene = new THREE.Scene();
    refs.current.scene = scene;

    // ── Camera ────────────────────────────────────────────────────
    const camera = new THREE.PerspectiveCamera(
      60,
      canvas.clientWidth / canvas.clientHeight,
      0.01,
      1000,
    );
    camera.position.set(0, PLAYER_HEIGHT, 5);
    refs.current.camera = camera;

    // ── Lights ────────────────────────────────────────────────────
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.3);
    scene.add(ambientLight);
    refs.current.ambientLight = ambientLight;

    const sunLight = new THREE.DirectionalLight(0xfff4e0, 3.0);
    sunLight.position.set(50, 80, 30);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.set(2048, 2048);
    sunLight.shadow.camera.near = 0.5;
    sunLight.shadow.camera.far = 300;
    sunLight.shadow.camera.left = -50;
    sunLight.shadow.camera.right = 50;
    sunLight.shadow.camera.top = 50;
    sunLight.shadow.camera.bottom = -50;
    scene.add(sunLight);
    refs.current.sunLight = sunLight;

    const moonLight = new THREE.DirectionalLight(0x4466aa, 0.0);
    moonLight.position.set(-50, 60, -30);
    scene.add(moonLight);
    refs.current.moonLight = moonLight;

    // ── Sky ───────────────────────────────────────────────────────
    const skyGeo = new THREE.SphereGeometry(500, 32, 15);
    const skyMat = new THREE.ShaderMaterial({
      uniforms: {
        topColor: { value: new THREE.Color(0x0077ff) },
        bottomColor: { value: new THREE.Color(0xffffff) },
        offset: { value: 33 },
        exponent: { value: 0.6 },
      },
      vertexShader: skyVertShader,
      fragmentShader: skyFragShader,
      side: THREE.BackSide,
    });
    const daySky = new THREE.Mesh(skyGeo, skyMat);
    scene.add(daySky);
    refs.current.daySky = daySky;

    const nightGeo = new THREE.SphereGeometry(490, 32, 15);
    const nightMat = new THREE.ShaderMaterial({
      uniforms: { opacity: { value: 0.0 } },
      vertexShader: nightSkyVert,
      fragmentShader: nightSkyFrag,
      side: THREE.BackSide,
      transparent: true,
    });
    const nightSphere = new THREE.Mesh(nightGeo, nightMat);
    scene.add(nightSphere);
    refs.current.nightSphere = nightSphere;

    // ── GLTF loaders ──────────────────────────────────────────────
    const dracoLoader = new DRACOLoader();
    dracoLoader.setDecoderPath(
      "https://www.gstatic.com/draco/versioned/decoders/1.5.6/",
    );
    const gltfLoader = new GLTFLoader();
    gltfLoader.setDRACOLoader(dracoLoader);
    refs.current.gltfLoader = gltfLoader;

    // ── HDR ───────────────────────────────────────────────────────
    new RGBELoader().load(
      "/cloud.hdr",
      (texture) => {
        texture.mapping = THREE.EquirectangularReflectionMapping;
        refs.current.envMap = texture;
        scene.environment = texture;
        applyDayNight(refs.current, dayNightRef.current);
      },
      undefined,
      (err) => {
        console.warn("HDR failed:", err);
        applyDayNight(refs.current, dayNightRef.current);
      },
    );

    // ── Ground plane ──────────────────────────────────────────────
    const groundGeo = new THREE.PlaneGeometry(2000, 2000);
    const groundMat = new THREE.MeshLambertMaterial({ color: 0x3a5a3a });
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    ground.name = "ground"; // Named so we can identify it in raycasting
    scene.add(ground);

    // ── Character state ───────────────────────────────────────────
    const char: CharacterState = {
      position: new THREE.Vector3(0, 0, 5),
      velocity: new THREE.Vector3(0, 0, 0),
      onGround: true,
      model: null,
      collidables: [],
      groundRay: new THREE.Raycaster(),
      wallRay: new THREE.Raycaster(),
      mixer: null,
      actions: {},
      currentAction: "",
      bodyYaw: 0,
    };

    // ── Input state ───────────────────────────────────────────────
    const keys: Record<string, boolean> = {};
    let yaw = 0;
    let pitch = 0;
    let isPointerLocked = false;

    // ── Load house ────────────────────────────────────────────────
    gltfLoader.load(
      "/house.glb",
      (gltf) => {
        const model = gltf.scene;
        model.position.y = MODEL_Y_OFFSET;
        model.traverse((node) => {
          if ((node as THREE.Mesh).isMesh) {
            node.castShadow = true;
            node.receiveShadow = true;
          }
        });
        scene.add(model);

        char.collidables = buildCollidables(scene);

        const box = new THREE.Box3().setFromObject(model);
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());

        let glbCam: THREE.Object3D | null = null;
        gltf.scene.traverse((node) => {
          if (!glbCam && (node as THREE.Camera).isCamera) glbCam = node;
        });

        if (glbCam) {
          (glbCam as THREE.Object3D).updateWorldMatrix(true, false);
          const wPos = new THREE.Vector3();
          const wQuat = new THREE.Quaternion();
          (glbCam as THREE.Object3D).matrixWorld.decompose(
            wPos,
            wQuat,
            new THREE.Vector3(),
          );
          wPos.y += MODEL_Y_OFFSET;
          char.position.set(wPos.x, wPos.y - PLAYER_HEIGHT, wPos.z);
          const euler = new THREE.Euler().setFromQuaternion(wQuat, "YXZ");
          yaw = euler.y;
          pitch = euler.x;
          char.bodyYaw = yaw;
        } else {
          const dist = Math.max(size.x, size.z) * FALLBACK_CAM.zFactor;
          char.position.set(
            center.x + size.x * FALLBACK_CAM.xFactor,
            0,
            center.z + dist,
          );
          char.bodyYaw = yaw;
        }

        camera.position.set(
          char.position.x,
          char.position.y + PLAYER_HEIGHT,
          char.position.z,
        );
      },
      undefined,
      (err) => console.error("House GLTF error:", err),
    );

    // ── Load human body ───────────────────────────────────────────
    gltfLoader.load(
      "/human.glb",
      (gltf) => {
        const humanModel = gltf.scene;
        humanModel.scale.setScalar(BODY_SCALE);
        humanModel.position.copy(BODY_OFFSET);

        humanModel.traverse((node) => {
          if ((node as THREE.Mesh).isMesh) {
            node.castShadow = false;
            node.receiveShadow = false;
            node.renderOrder = 1;
          }
        });

        camera.add(humanModel);
        scene.add(camera);
        char.model = humanModel;

        if (gltf.animations.length > 0) {
          char.mixer = new THREE.AnimationMixer(humanModel);
          for (const clip of gltf.animations) {
            const action = char.mixer.clipAction(clip);
            char.actions[clip.name] = action;
          }

          const idleNames = ["Idle", "idle", "T-Pose", "TPose", "bind"];
          for (const n of idleNames) {
            if (char.actions[n]) {
              char.actions[n].play();
              char.currentAction = n;
              break;
            }
          }
          if (!char.currentAction && gltf.animations.length > 0) {
            const firstName = gltf.animations[0].name;
            char.actions[firstName].play();
            char.currentAction = firstName;
          }
        }
      },
      undefined,
      (err) => console.warn("human.glb not found:", err),
    );

    // ── Drag-and-drop light placement ─────────────────────────────
    // We handle dragover to allow drop, and drop to place a light.
    // The canvas uses `pointer-events: none` during pointer lock so
    // we listen on the wrapper div (parent) as fallback.
    const handleDragOver = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };

    const handleDrop = (e: DragEvent) => {
      e.preventDefault();
      const transferData = e.dataTransfer?.getData("application/light-source");
      if (transferData !== "light") return;

      const { scene: sc, camera: cam, gltfLoader: loader } = refs.current;
      if (!sc || !cam || !loader) return;

      const worldPos = screenToWorldGround(
        e.clientX,
        e.clientY,
        canvas,
        cam,
        sc,
      );
      if (!worldPos) {
        console.warn("Could not determine drop position in 3D world");
        return;
      }

      placeLightAtPosition(worldPos, sc, loader, refs.current.placedLights);
      console.log(
        `Light placed at (${worldPos.x.toFixed(2)}, ${worldPos.y.toFixed(2)}, ${worldPos.z.toFixed(2)})`,
      );
    };

    canvas.addEventListener("dragover", handleDragOver);
    canvas.addEventListener("drop", handleDrop);

    // ── Input listeners ───────────────────────────────────────────
    const onKeyDown = (e: KeyboardEvent) => {
      keys[e.code] = true;
    };
    const onKeyUp = (e: KeyboardEvent) => {
      keys[e.code] = false;
    };
    const onMouseMove = (e: MouseEvent) => {
      if (!isPointerLocked) return;
      yaw -= e.movementX * 0.002;
      pitch -= e.movementY * 0.002;
      pitch = Math.max(-Math.PI / 2.5, Math.min(Math.PI / 2.5, pitch));
    };
    const onPointerLockChange = () => {
      isPointerLocked = document.pointerLockElement === canvas;
    };
    const requestLock = () => canvas.requestPointerLock();
    canvas.addEventListener("click", requestLock);
    document.addEventListener("pointerlockchange", onPointerLockChange);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("keyup", onKeyUp);
    document.addEventListener("mousemove", onMouseMove);

    // ── Resize ────────────────────────────────────────────────────
    const onResize = () => {
      renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
      camera.aspect = canvas.clientWidth / canvas.clientHeight;
      camera.updateProjectionMatrix();
    };
    window.addEventListener("resize", onResize);

    // ── Render loop ───────────────────────────────────────────────
    const clock = new THREE.Clock();
    const _forward = new THREE.Vector3();
    const _right = new THREE.Vector3();
    const _worldUp = new THREE.Vector3(0, 1, 0);
    const _flatForward = new THREE.Vector3();

    const animate = () => {
      refs.current.frameId = requestAnimationFrame(animate);
      const dt = Math.min(clock.getDelta(), 0.05);

      camera.quaternion.setFromEuler(new THREE.Euler(pitch, yaw, 0, "YXZ"));
      camera.getWorldDirection(_forward);
      _right.crossVectors(_forward, _worldUp).normalize();
      _flatForward.set(_forward.x, 0, _forward.z).normalize();

      const isSprinting = keys["ShiftLeft"] || keys["ShiftRight"];
      const speed = isSprinting ? PLAYER_SPRINT : PLAYER_SPEED;
      const moveInput = new THREE.Vector3();

      if (keys["KeyW"] || keys["ArrowUp"])
        moveInput.addScaledVector(_flatForward, speed);
      if (keys["KeyS"] || keys["ArrowDown"])
        moveInput.addScaledVector(_flatForward, -speed);
      if (keys["KeyD"] || keys["ArrowRight"])
        moveInput.addScaledVector(_right, speed);
      if (keys["KeyA"] || keys["ArrowLeft"])
        moveInput.addScaledVector(_right, -speed);

      const isMovingHorizontally = moveInput.lengthSq() > 0.01;

      if (char.onGround) {
        char.velocity.y = 0;
        if (keys["Space"]) {
          char.velocity.y = JUMP_SPEED;
          char.onGround = false;
        }
      } else {
        char.velocity.y += GRAVITY * dt;
      }

      const groundY = getGroundHeight(char, char.position);
      const delta = new THREE.Vector3(
        moveInput.x * dt,
        char.velocity.y * dt,
        moveInput.z * dt,
      );

      const actualDelta = moveAndSlide(char, delta, groundY);
      char.position.add(actualDelta);

      const newGroundY = getGroundHeight(char, char.position);
      if (
        char.position.y <= newGroundY + GROUND_SNAP_DIST &&
        char.velocity.y <= 0
      ) {
        char.position.y = newGroundY;
        char.onGround = true;
        char.velocity.y = 0;
      } else if (char.position.y < newGroundY) {
        char.position.y = newGroundY;
        char.onGround = true;
        char.velocity.y = 0;
      } else {
        char.onGround = false;
      }

      camera.position.set(
        char.position.x,
        char.position.y + PLAYER_HEIGHT,
        char.position.z,
      );

      if (char.model) {
        if (isMovingHorizontally) {
          const targetYaw = Math.atan2(moveInput.x, moveInput.z);
          const cameraYaw = yaw;
          const relativeYaw = targetYaw - cameraYaw;
          char.model.rotation.set(0, relativeYaw, 0);

          const walkName = isSprinting
            ? findAction(char.actions, ["Run", "run", "Sprint", "sprint"])
            : findAction(char.actions, ["Walk", "walk", "Walking"]);
          if (walkName) playAction(char, walkName);
        } else {
          char.model.rotation.set(0, 0, 0);
          const idleName = findAction(char.actions, [
            "Idle",
            "idle",
            "T-Pose",
            "TPose",
            "Stand",
            "stand",
          ]);
          if (idleName) playAction(char, idleName);
        }
      }

      if (char.mixer) char.mixer.update(dt);
      renderer.render(scene, camera);
    };
    animate();

    applyDayNight(refs.current, dayNightRef.current);

    return () => {
      cancelAnimationFrame(refs.current.frameId);
      renderer.dispose();
      if (char.model) camera.remove(char.model);
      scene.remove(camera);
      canvas.removeEventListener("click", requestLock);
      canvas.removeEventListener("dragover", handleDragOver);
      canvas.removeEventListener("drop", handleDrop);
      document.removeEventListener("pointerlockchange", onPointerLockChange);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("resize", onResize);
    };
  }, [canvasRef]);
}

// ── Day/night system ──────────────────────────────────────────────
function applyDayNight(refs: SceneRefs, t: number) {
  const {
    renderer,
    scene,
    envMap,
    ambientLight,
    sunLight,
    moonLight,
    nightSphere,
    daySky,
  } = refs;
  if (!renderer || !scene) return;

  renderer.toneMappingExposure = 0.08 + t * 0.92;
  if (envMap) scene.environmentIntensity = 0.05 + t * 0.95;

  if (ambientLight) {
    ambientLight.intensity = 0.05 + t * 0.5;
    ambientLight.color.lerpColors(
      new THREE.Color(0x111133),
      new THREE.Color(0xfff8f0),
      t,
    );
  }
  if (sunLight) sunLight.intensity = Math.pow(t, 1.5) * 3.5;
  if (moonLight) moonLight.intensity = Math.pow(1 - t, 2) * 0.6;

  if (nightSphere) {
    (nightSphere.material as THREE.ShaderMaterial).uniforms.opacity.value =
      1 - t;
  }
  if (daySky) {
    const mat = daySky.material as THREE.ShaderMaterial;
    if (t > 0.5) {
      const dt = (t - 0.5) * 2;
      mat.uniforms.topColor.value.lerpColors(
        new THREE.Color(0xff6600),
        new THREE.Color(0x0077ff),
        dt,
      );
      mat.uniforms.bottomColor.value.lerpColors(
        new THREE.Color(0xff9944),
        new THREE.Color(0xffffff),
        dt,
      );
    } else {
      const dt = t * 2;
      mat.uniforms.topColor.value.lerpColors(
        new THREE.Color(0x000011),
        new THREE.Color(0xff6600),
        dt,
      );
      mat.uniforms.bottomColor.value.lerpColors(
        new THREE.Color(0x050510),
        new THREE.Color(0xff9944),
        dt,
      );
    }
  }
}

function buildCollidables(scene: THREE.Scene): THREE.Mesh[] {
  const meshes: THREE.Mesh[] = [];
  scene.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (mesh.geometry instanceof THREE.SphereGeometry) return;
    if (mesh.geometry instanceof THREE.PlaneGeometry) return;
    mesh.updateWorldMatrix(true, false);
    meshes.push(mesh);
  });
  return meshes;
}
