/** debug 侧 `RuntimeConfig` → Rust `set_params` 全量参数（snake_case，共 15 个键）。 */
import { buildPhysicsParams as sharedBuildPhysicsParams } from '../../../../src/ts-shared/phys/params.js';
import type { RuntimeConfig } from '../config.js';

/** 构造全量参数对象（主线程渲染物理实例与权威 Worker 同参）。 `yawBindSpeed` / `noclipSpeed` 取自 `config.input`，其余取自 `config.physics`。 */
export function buildDebugPredictionParams(config: RuntimeConfig): Record<string, unknown> {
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
