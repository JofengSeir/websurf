/** debug 端共享类型声明：物理面板快照、准星命中信息与场景加载载荷。 */

export type { KeyState } from '../../../../src/ts-shared/input/key-mask.js';

/** 物理参数快照（参数/碰撞箱变更后由 InputBridge 回传，面板渲染用）。 */
export interface PhysicsSnapshotMessage {
  type: 'physics-snapshot';
  params: Array<{ name: string; value: number | boolean; source: string }>;
  hull: {
    halfWidth: number;
    standHeight: number;
    duckHeight: number;
    source: string;
    isDefault: boolean;
  };
  autoRestoreHull: boolean;
}

/** 准星射线检测结果（hover 查看模型 / 实体平面 / 触发面）。 */
export type { DebugPlaneInfo as PlaneInfo } from '../../../../src/debug-tools/types.js';

/** 主线程解析 BSP 后交给渲染器的场景数据（主线程本地结构，不过线程）。 */
export type { SceneDataMessage } from '../../../../src/ts-shared/world/scene-data.js';
