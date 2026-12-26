/** 启停同时影响几何与碰撞。模型隐藏只影响几何，装饰属性只影响碰撞。 */
export class BrushState {
  readonly enabled = new Map<number, boolean>();
  readonly nonBlocking = new Set<number>();
  readonly hiddenProps = new Set<number>();

  visible(entity: number): boolean {
    return this.enabled.get(entity) !== false && !this.hiddenProps.has(entity);
  }

  collides(entity: number): boolean {
    return this.enabled.get(entity) !== false && !this.nonBlocking.has(entity);
  }

  solidOverride(entity: number): boolean | undefined {
    return this.nonBlocking.has(entity) ? false : this.enabled.get(entity);
  }

  forEachSolid(callback: (entity: number, solid: boolean) => void): void {
    for (const entity of this.enabled.keys()) callback(entity, this.collides(entity));
    for (const entity of this.nonBlocking) {
      if (!this.enabled.has(entity)) callback(entity, false);
    }
  }

  remove(entity: number): void {
    this.enabled.delete(entity);
    this.nonBlocking.delete(entity);
    this.hiddenProps.delete(entity);
  }

  clear(): void {
    this.enabled.clear();
    this.nonBlocking.clear();
    this.hiddenProps.clear();
  }
}
