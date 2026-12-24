import * as THREE from 'three';

interface SkyRoom {
  shell: THREE.Object3D;
  bounds: THREE.Box3;
  members: THREE.Object3D[];
}

const rooms = new WeakMap<THREE.Object3D, SkyRoom | null>();

// A single inward-facing brush enclosure can share one VIS cluster with the exterior.
// Require all six full rectangular faces around sky_camera before applying this fallback.
function isShell(group: THREE.Object3D, bounds: THREE.Box3): boolean {
  if (group.children.length !== 6) return false;
  const center = bounds.getCenter(new THREE.Vector3());
  const point = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const planes = new Set<number>();
  for (const child of group.children) {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return false;
    const { position } = mesh.geometry.attributes;
    const index = mesh.geometry.index;
    if (!position || (index?.count ?? position.count) !== 6) return false;
    const face = new THREE.Box3().setFromObject(mesh, true);
    const axis = [0, 1, 2].find(i => face.max.getComponent(i) - face.min.getComponent(i) < 0.01);
    if (axis === undefined) return false;
    const high = face.min.getComponent(axis) > center.getComponent(axis);
    const corners = new Set<number>();
    const triangle = new THREE.Triangle();
    const vertices = [triangle.a, triangle.b, triangle.c];
    for (let i = 0; i < 6; i++) {
      point.fromBufferAttribute(position, index?.getX(i) ?? i).applyMatrix4(mesh.matrixWorld);
      vertices[i % 3].copy(point);
      if (i % 3 === 2 && triangle.getNormal(normal).getComponent(axis) * (high ? -1 : 1) < 0.999) return false;
      let corner = 0;
      for (let j = 0; j < 3; j++) {
        const v = point.getComponent(j);
        if (Math.abs(v - bounds.max.getComponent(j)) < 0.01) corner |= 1 << j;
        else if (Math.abs(v - bounds.min.getComponent(j)) >= 0.01) return false;
      }
      corners.add(corner);
    }
    if (corners.size !== 4) return false;
    planes.add(axis * 2 + Number(high));
  }
  return planes.size === 6;
}

function findRoom(root: THREE.Object3D, origin: readonly number[]): SkyRoom | null {
  root.updateWorldMatrix(true, true);
  const eye = new THREE.Vector3().fromArray(origin);
  const groups = root.children.filter(o => (o as THREE.Group).isGroup);
  for (const shell of groups) {
    if (shell.children.length !== 6) continue;
    const bounds = new THREE.Box3().setFromObject(shell, true);
    if (!bounds.containsPoint(eye) || !isShell(shell, bounds)) continue;
    const members = groups.filter(group => bounds.intersectsBox(new THREE.Box3().setFromObject(group)));
    return { shell, bounds, members };
  }
  return null;
}

export function drawSkyRoom(root: THREE.Object3D, origin: readonly number[], eye: THREE.Vector3, draw: () => void): void {
  let room = rooms.get(root);
  if (room === undefined) {
    room = findRoom(root, origin);
    rooms.set(root, room);
  }
  if (!room || !room.shell.visible || room.bounds.containsPoint(eye)) return draw();
  const hidden = room.members.filter(o => o.visible);
  for (const obj of hidden) obj.visible = false;
  try {
    draw();
  } finally {
    for (const obj of hidden) obj.visible = true;
  }
}
