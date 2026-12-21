/** debug 侧配置 → Rust `set_params` 全量参数（snake_case，共 15 个键）。 */
import { buildPhysicsParams as sharedBuildPhysicsParams } from '../../ts-shared/phys/params.js';

export interface DebugPredictionConfigLike {
  physics: {
    gravity: number;
    accelerate: number;
    friction: number;
    stopSpeed: number;
    jumpSpeed: number;
    airAccel: number;
    maxSpeed: number;
    walkSpeed: number;
    crouchSpeed: number;
    autobhop: boolean;
    bhopSpeedClamp: boolean;
  };
  input: {
    yawBindSpeed: number;
    noclipSpeed: number;
  };
}

export function buildDebugPredictionParams(config: DebugPredictionConfigLike): Record<string, unknown> {
  const p = config.physics;
  return sharedBuildPhysicsParams(
    {
      gravity: p.gravity,
      accelerate: p.accelerate,
      friction: p.friction,
      stopSpeed: p.stopSpeed,
      jumpSpeed: p.jumpSpeed,
      airAccel: p.airAccel,
      maxSpeed: p.maxSpeed,
      walkSpeed: p.walkSpeed,
      crouchSpeed: p.crouchSpeed,
      autobhop: p.autobhop,
      bhopSpeedClamp: p.bhopSpeedClamp,
    },
    {
      yawBindSpeed: config.input.yawBindSpeed,
      noclipSpeed: config.input.noclipSpeed,
    },
  );
}
