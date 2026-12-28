/** Source 的 parentname 解析到一个父实体。重新挂接时同步维护两个方向的索引。 */
export class ParentLinks {
  readonly children = new Map<number, number[]>();
  private readonly owners = new Map<number, number>();

  clear(): void {
    this.children.clear();
    this.owners.clear();
  }

  attach(child: number, parent?: number): boolean {
    const previous = this.owners.get(child);
    if (previous === parent || child === parent) return false;
    for (let ancestor = parent; ancestor !== undefined; ancestor = this.owners.get(ancestor)) {
      if (ancestor === child) return false;
    }
    if (previous !== undefined) {
      const siblings = this.children.get(previous)!;
      siblings.splice(siblings.indexOf(child), 1);
      if (!siblings.length) this.children.delete(previous);
      this.owners.delete(child);
    }
    if (parent !== undefined) {
      const siblings = this.children.get(parent);
      if (siblings) siblings.push(child);
      else this.children.set(parent, [child]);
      this.owners.set(child, parent);
    }
    return true;
  }

  owns(parent: number, child: number): boolean {
    return this.owners.get(child) === parent;
  }

  remove(entity: number): void {
    this.attach(entity);
    for (const child of this.children.get(entity) ?? []) this.owners.delete(child);
    this.children.delete(entity);
  }
}
