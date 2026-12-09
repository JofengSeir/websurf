/** 物理面板参数名 → wasm `set_params` 的 snake_case 键名（13 项）。 */
export const PANEL_TO_RUST: Record<string, string> = {
  maxSpeed: 'run_speed',
  walkSpeed: 'walk_speed',
  crouchSpeed: 'crouch_speed',
  airAccelerate: 'air_accelerate',
  gravity: 'gravity',
  accelerate: 'accelerate',
  friction: 'friction',
  stopSpeed: 'stop_speed',
  jumpHeight: 'jump_height',
  autobhop: 'autobhop',
  bhopSpeedClamp: 'bhop_speed_clamp',
  pushOut: 'push_out',
  pushOutOnlyWhenSolid: 'push_out_only_when_solid',
};
