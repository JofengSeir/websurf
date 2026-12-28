import type * as THREE from 'three';
import pistol from './pistol.json';

/** The asset is in view space with the muzzle on -Z. Keep each rig's geometry lifetime independent. */
export function pistolParts(three: typeof THREE) {
  return Object.entries(pistol.parts).map(([name, part]) => {
    const geometry = new three.BufferGeometry();
    geometry.setAttribute('position', new three.Float32BufferAttribute(part.position.map(v => v / 30000), 3));
    geometry.setAttribute('normal', new three.Int8BufferAttribute(part.normal, 3, true));
    geometry.setIndex(part.indices);
    return { name, geometry };
  });
}
