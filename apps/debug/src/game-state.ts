/** 计时挑战状态机（debug 端入口）：委托共享 `SurfTimer`，同时保留旧版传送/移动回退接口。 */
import type { Vec3 } from '../../../src/debug-tools/physics/math/vec3.js';
import type { TeleportDestination } from '../../../src/debug-tools/world/teleport-manager.js';
import type { MapZone, MapZoneLayout } from '../../../src/ts-shared/gameplay/map-zones.js';
import {
	formatTime,
	SurfTimer,
	type SurfTimerSnapshot,
	type TimerPhase,
} from '../../../src/ts-shared/gameplay/surf-timer.js';

export type GamePhase = TimerPhase;
export type GameSnapshot = SurfTimerSnapshot;
export { formatTime };

export class GameState {
	private readonly timer = new SurfTimer();

	setZoneLayout(layout: MapZoneLayout | null): void {
		this.timer.setLayout(layout);
	}

	onActiveZonesChange(activeZones: readonly MapZone[]): void {
		this.timer.onZoneState(activeZones);
	}

	setInitialSpawn(pos: Vec3, yaw: number): void {
		this.timer.setInitialSpawn(pos, yaw);
	}

	getSnapshot(): GameSnapshot {
		return this.timer.getSnapshot();
	}

	reset(): void {
		this.timer.reset();
	}

	onPlayerMove(): void {
		this.timer.onPlayerMove();
	}

	onTeleport(dest: TeleportDestination): boolean {
		return this.timer.onTeleport(dest);
	}

	onDeath(): void {
		this.timer.onDeath();
	}

	consumeJustDied(): boolean {
		return this.timer.consumeJustDied();
	}

	getRespawnPos(): { pos: Vec3; yaw: number } | null {
		return this.timer.getRespawnPos();
	}
}
