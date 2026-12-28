import { offsetBetween, worldVec3, type WorldEulerRad, type WorldOffset, type WorldVec3, threeEulerToWorldQuat, worldQuatConjugate, worldQuatMultiply, worldQuatRotate, worldQuatToThreeEuler } from '../../coords.js';
import type { Entity } from '../../entity/base-entity.js';
import type { Vec3 } from '../../entity/types.js';

/** SetParent 保留绑定瞬间的世界位姿。行程和模板朝向都已包含在该位姿内。 */
export class ParentBinding {
  private readonly position: WorldOffset;
  private readonly rotation;
  private readonly inverseParent;
  private readonly inverseLocal;
  private readonly travel: Vec3;

  constructor(readonly parent: Entity, child: Entity, parentAngles: WorldEulerRad, childAngles: WorldEulerRad) {
    this.position = offsetBetween(worldVec3(...parent.origin), worldVec3(...child.origin));
    this.inverseParent = worldQuatConjugate(threeEulerToWorldQuat(parentAngles));
    this.rotation = threeEulerToWorldQuat(childAngles);
    this.inverseLocal = worldQuatConjugate(threeEulerToWorldQuat(child.get<WorldEulerRad>('localRotationRad') ?? [0, 0, 0]));
    this.travel = child.get<Vec3>('localTravel') ?? [0, 0, 0];
  }

  resolve(child: Entity, base: WorldVec3, parentAngles: WorldEulerRad): { offset: WorldOffset; angles: WorldEulerRad } {
    const delta = worldQuatMultiply(threeEulerToWorldQuat(parentAngles), this.inverseParent);
    const travel = child.get<Vec3>('localTravel') ?? this.travel;
    const r = worldQuatRotate(delta, [
      this.position[0] + travel[0] - this.travel[0],
      this.position[1] + travel[1] - this.travel[1],
      this.position[2] + travel[2] - this.travel[2],
    ]);
    const origin = this.parent.origin;
    const local = child.get<WorldEulerRad>('localRotationRad');
    const rotation = local
      ? worldQuatMultiply(this.rotation, worldQuatMultiply(this.inverseLocal, threeEulerToWorldQuat(local)))
      : this.rotation;
    return {
      offset: offsetBetween(base, worldVec3(origin[0] + r[0], origin[1] + r[1], origin[2] + r[2])),
      angles: worldQuatToThreeEuler(worldQuatMultiply(delta, rotation)),
    };
  }
}
