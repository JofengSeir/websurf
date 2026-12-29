/** debug 与 game 共用的 InputBridge 基类：收敛重生、传送与基础配置合并。 */

export interface InputBridgeRendererLike {
  respawn(): void;
  teleportToSpawn(index: number): void;
  teleportToPos?(pos: [number, number, number], yaw?: number): void;
  setPredictionParams(params: Record<string, unknown>): void;
  setPredictionHull(halfWidth: number, standHeight: number, duckHeight: number): void;
}

export abstract class BaseInputBridge<
  TConfig extends object,
  TRenderer extends InputBridgeRendererLike,
> {
  constructor(
    protected readonly renderer: TRenderer,
    protected readonly config: TConfig,
  ) {}

  sendRespawn(): void {
    this.renderer.respawn();
  }

  sendTeleport(target: number): void {
    this.renderer.teleportToSpawn(target);
  }

  sendTeleportToPos(pos: [number, number, number], yaw?: number): void {
    this.renderer.teleportToPos?.(pos, yaw);
  }
}
