/** 实体系统的叶层类型：零 import，只放不依赖任何其它模块的纯数据结构。 */

export type Vec3 = [number, number, number];

export interface Color32 {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** `variant_t` 里 `FIELD_EHANDLE` 值的可携带部分（避免与 Entity 类循环依赖）。 */
export interface EntityRef {
  readonly targetname: string;
  readonly classname: string;
  /** 运行期实体下标；仅脚本上下文等需要按实例定位的引用携带。 */
  readonly index?: number;
}
