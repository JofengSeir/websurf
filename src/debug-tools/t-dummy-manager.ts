/** 仅 debug 使用的 T 阵营测试人物（假人）：在玩家正前方生成，支持射击受击与一键清空。 */
import * as THREE from 'three';

export interface TDummySnapshot {
  id: number;
  entityIndex: number | null;
  name: string;
  team: 2;
  hp: number;
  maxHp: number;
  alive: boolean;
  pos: [number, number, number];
  yawDeg: number;
}

interface TDummyRecord {
  id: number;
  entityIndex: number | null;
  name: string;
  hp: number;
  maxHp: number;
  alive: boolean;
  pos: [number, number, number];
  yawRad: number;
  group: THREE.Group;
  torsoMat: THREE.MeshBasicMaterial;
}

const HULL_HALF_WIDTH = 16;
const HULL_HEIGHT = 72;
const DEG2RAD = Math.PI / 180;

function rayAabbDistance(
  origin: readonly [number, number, number],
  dir: readonly [number, number, number],
  mins: readonly [number, number, number],
  maxs: readonly [number, number, number],
  maxDist: number,
): number | null {
  let tmin = 0;
  let tmax = maxDist;
  for (let i = 0; i < 3; i++) {
    const d = dir[i];
    if (Math.abs(d) < 1e-8) {
      if (origin[i] < mins[i] || origin[i] > maxs[i]) return null;
      continue;
    }
    const inv = 1 / d;
    let t1 = (mins[i] - origin[i]) * inv;
    let t2 = (maxs[i] - origin[i]) * inv;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }
  return tmin >= 0 && tmin <= maxDist ? tmin : null;
}

function buildTDummyMesh(): { group: THREE.Group; torsoMat: THREE.MeshBasicMaterial } {
  const group = new THREE.Group();
  // BSP 场景使用烘焙光图着色器、不配 Three 场景光源，必须使用 MeshBasicMaterial 避免模型发黑。
  const skinMat = new THREE.MeshBasicMaterial({ color: 0xdfb28f });
  const torsoMat = new THREE.MeshBasicMaterial({ color: 0xb93838 });
  const armMat = new THREE.MeshBasicMaterial({ color: 0x8d2b2b });
  const pantsMat = new THREE.MeshBasicMaterial({ color: 0x454f5e });
  const bootMat = new THREE.MeshBasicMaterial({ color: 0x262a30 });
  const bandanaMat = new THREE.MeshBasicMaterial({ color: 0xff3b3b });
  const eyeMat = new THREE.MeshBasicMaterial({ color: 0xfff0c2 });
  const ringMat = new THREE.MeshBasicMaterial({ color: 0xef4444, transparent: true, opacity: 0.72, side: THREE.DoubleSide, depthWrite: false });

  // 双腿 + 靴子（脚底 y=0，总高 72 HU 对齐 CS:S 人物碰撞盒）
  const legGeo = new THREE.BoxGeometry(6.5, 28, 7);
  const leftLeg = new THREE.Mesh(legGeo, pantsMat);
  leftLeg.position.set(-5, 16, 0);
  const rightLeg = new THREE.Mesh(legGeo, pantsMat);
  rightLeg.position.set(5, 16, 0);

  const bootGeo = new THREE.BoxGeometry(7, 5, 10);
  const leftBoot = new THREE.Mesh(bootGeo, bootMat);
  leftBoot.position.set(-5, 2.5, 1.2);
  const rightBoot = new THREE.Mesh(bootGeo, bootMat);
  rightBoot.position.set(5, 2.5, 1.2);

  // 躯干（T 阵营红色战术背心）
  const torso = new THREE.Mesh(new THREE.BoxGeometry(19, 25, 11), torsoMat);
  torso.position.set(0, 42.5, 0);

  // 双臂
  const armGeo = new THREE.BoxGeometry(5.5, 23, 6);
  const leftArm = new THREE.Mesh(armGeo, armMat);
  leftArm.position.set(-12.5, 42, 0);
  const rightArm = new THREE.Mesh(armGeo, armMat);
  rightArm.position.set(12.5, 42, 0);

  // 头部 + 红色头带 + 眼部标识（朝向 +Z 局部前方）
  const head = new THREE.Mesh(new THREE.BoxGeometry(11, 12, 11), skinMat);
  head.position.set(0, 62, 0);
  const bandana = new THREE.Mesh(new THREE.BoxGeometry(11.6, 3.2, 11.6), bandanaMat);
  bandana.position.set(0, 64.5, 0);
  const visor = new THREE.Mesh(new THREE.BoxGeometry(8, 2.4, 1.2), eyeMat);
  visor.position.set(0, 62.2, 5.4);

  // 脚底 T 阵营红色标识环
  const ring = new THREE.Mesh(new THREE.RingGeometry(15, 18.5, 28), ringMat);
  ring.rotation.x = -Math.PI * 0.5;
  ring.position.y = 0.8;

  group.add(leftLeg, rightLeg, leftBoot, rightBoot, torso, leftArm, rightArm, head, bandana, visor, ring);
  return { group, torsoMat };
}

/** 场景中的 debug T 人物管理器。 */
export class TDummyManager {
  private readonly root = new THREE.Group();
  private readonly dummies: TDummyRecord[] = [];
  private attachedScene: THREE.Scene | null = null;
  private nextId = 1;

  constructor() {
    this.root.name = 'websurf_debug_t_dummies';
  }

  attach(scene: THREE.Scene | null): void {
    if (this.attachedScene === scene) return;
    if (this.attachedScene) this.attachedScene.remove(this.root);
    this.attachedScene = scene;
    if (scene) scene.add(this.root);
  }

  /** 在玩家正前方 `distance` HU 处生成一个面向玩家的 T 人物（可选绑定实体系统下标）。 */
  spawnInFrontOf(
    playerPos: { x: number; y: number; z: number },
    playerYawDeg: number,
    distance = 96,
    maxHp = 100,
    registerEntity?: (pos: [number, number, number], maxHp: number, name: string) => number | null,
  ): TDummySnapshot {
    const yawRad = playerYawDeg * DEG2RAD;
    const x = playerPos.x - Math.sin(yawRad) * distance;
    const y = playerPos.y;
    const z = playerPos.z - Math.cos(yawRad) * distance;
    const { group, torsoMat } = buildTDummyMesh();
    group.position.set(x, y, z);
    // 局部前方为 +Z，设 rotation.y = yawRad 时正好面朝玩家。
    group.rotation.y = yawRad;
    this.root.add(group);
    const id = this.nextId++;
    const name = `T_Bot_${id}`;
    const entityIndex = registerEntity ? registerEntity([x, y, z], maxHp, name) : null;
    const rec: TDummyRecord = {
      id,
      entityIndex,
      name,
      hp: maxHp,
      maxHp,
      alive: true,
      pos: [x, y, z],
      yawRad,
      group,
      torsoMat,
    };
    this.dummies.push(rec);
    return this.toSnapshot(rec);
  }

  /** 射击命中检测：返回命中的 T 人物快照（扣血、闪红，血量归零倒地隐藏）。 */
  damageFromRay(
    eye: readonly [number, number, number],
    dir: readonly [number, number, number],
    damage: number,
    reach = 4096,
  ): TDummySnapshot | null {
    let best: TDummyRecord | null = null;
    let bestDist = reach;
    for (const rec of this.dummies) {
      if (!rec.alive) continue;
      const mins: [number, number, number] = [rec.pos[0] - HULL_HALF_WIDTH, rec.pos[1], rec.pos[2] - HULL_HALF_WIDTH];
      const maxs: [number, number, number] = [rec.pos[0] + HULL_HALF_WIDTH, rec.pos[1] + HULL_HEIGHT, rec.pos[2] + HULL_HALF_WIDTH];
      const hit = rayAabbDistance(eye, dir, mins, maxs, bestDist);
      if (hit !== null && hit < bestDist) {
        bestDist = hit;
        best = rec;
      }
    }
    if (!best) return null;
    best.hp = Math.max(0, best.hp - damage);
    // 射击击退：沿子弹水平方向小幅击退，方便测试 ZE 控尸/把 T 推入地雷区。
    const hLen = Math.hypot(dir[0], dir[2]);
    if (hLen > 1e-4) {
      const kb = Math.min(28, Math.max(8, damage * 0.45));
      best.pos[0] += (dir[0] / hLen) * kb;
      best.pos[2] += (dir[2] / hLen) * kb;
      best.group.position.set(best.pos[0], best.pos[1], best.pos[2]);
    }
    best.torsoMat.color.setHex(0xff6b6b);
    const hitRec = best;
    setTimeout(() => {
      if (hitRec.alive) hitRec.torsoMat.color.setHex(0xb93838);
    }, 120);
    if (best.hp <= 0) {
      best.alive = false;
      best.group.rotation.x = -Math.PI * 0.48;
      best.group.position.y = best.pos[1] + 6;
    }
    return this.toSnapshot(best);
  }

  /** 从实体系统同步地图伤害与位移（地雷 env_explosion / trigger_hurt / trigger_push / trigger_teleport）到可视假人。 */
  syncFromEntities(
    readState: (entityIndex: number) => { health: number; origin: [number, number, number] } | null,
  ): boolean {
    let changed = false;
    for (const rec of this.dummies) {
      if (rec.entityIndex === null) continue;
      const state = readState(rec.entityIndex);
      if (!state) continue;
      const dx = state.origin[0] - rec.pos[0];
      const dy = state.origin[1] - rec.pos[1];
      const dz = state.origin[2] - rec.pos[2];
      if (Math.abs(dx) > 1e-2 || Math.abs(dy) > 1e-2 || Math.abs(dz) > 1e-2) {
        rec.pos[0] = state.origin[0];
        rec.pos[1] = state.origin[1];
        rec.pos[2] = state.origin[2];
        rec.group.position.set(rec.pos[0], rec.alive ? rec.pos[1] : rec.pos[1] + 6, rec.pos[2]);
        changed = true;
      }
      if (!rec.alive) continue;
      if (state.health >= rec.hp) continue;
      rec.hp = Math.max(0, state.health);
      changed = true;
      rec.torsoMat.color.setHex(0xff6b6b);
      setTimeout(() => {
        if (rec.alive) rec.torsoMat.color.setHex(0xb93838);
      }, 140);
      if (rec.hp <= 0) {
        rec.alive = false;
        rec.group.rotation.x = -Math.PI * 0.48;
        rec.group.position.y = rec.pos[1] + 6;
      }
    }
    return changed;
  }

  list(): TDummySnapshot[] {
    return this.dummies.map((r) => this.toSnapshot(r));
  }

  clear(): number {
    const count = this.dummies.length;
    for (const rec of this.dummies) this.root.remove(rec.group);
    this.dummies.length = 0;
    return count;
  }

  dispose(): void {
    this.clear();
    if (this.attachedScene) this.attachedScene.remove(this.root);
    this.attachedScene = null;
  }

  private toSnapshot(rec: TDummyRecord): TDummySnapshot {
    return {
      id: rec.id,
      entityIndex: rec.entityIndex,
      name: rec.name,
      team: 2,
      hp: rec.hp,
      maxHp: rec.maxHp,
      alive: rec.alive,
      pos: [Math.round(rec.pos[0]), Math.round(rec.pos[1]), Math.round(rec.pos[2])],
      yawDeg: Math.round((rec.yawRad / DEG2RAD) * 10) / 10,
    };
  }
}
