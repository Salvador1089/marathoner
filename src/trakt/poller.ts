import type { TraktClient } from "./client";
import type { TraktReconciler } from "./reconciler";
import type { TraktHistoryItem, TraktSettings } from "./types";

/**
 * Device-local storage key for background auto-polling. Stored in
 * window.localStorage rather than synced data.json so multiple Obsidian
 * devices sharing an iCloud-synced vault do not race Trakt refresh tokens or
 * produce note conflict copies.
 */
export const TRAKT_AUTO_POLL_LOCAL_KEY = "marathoner:trakt-auto-poll-this-device";

export const MAX_SEEN_HISTORY_IDS = 500;
export const CURSOR_OVERLAP_MS = 60_000;

export interface LocalStorageLike {
	getItem: (key: string) => string | null;
	setItem: (key: string, value: string) => void;
}

function getDefaultStorage(): LocalStorageLike | null {
	try {
		if (typeof window !== "undefined" && window.localStorage) {
			return window.localStorage;
		}
	} catch {
		// Restricted environment or unavailable storage.
	}
	return null;
}

export function isDeviceAutoPollEnabled(storage: LocalStorageLike | null = getDefaultStorage()): boolean {
	if (!storage) return false;
	try {
		return storage.getItem(TRAKT_AUTO_POLL_LOCAL_KEY) === "true";
	} catch {
		return false;
	}
}

export function setDeviceAutoPollEnabled(
	enabled: boolean,
	storage: LocalStorageLike | null = getDefaultStorage()
): void {
	if (!storage) return;
	try {
		storage.setItem(TRAKT_AUTO_POLL_LOCAL_KEY, enabled ? "true" : "false");
	} catch {
		// Ignore storage quota / privacy-mode failures.
	}
}

export interface TraktSyncOptions {
	/** Bypass the /sync/last_activities early-exit check. */
	force?: boolean;
	/** Explicit ISO start timestamp for initial backfill. */
	backfillStartAt?: string;
}

export interface TraktSyncResult {
	status: "synced" | "no_changes" | "already_running" | "not_connected" | "error";
	processed: number;
	skipped: number;
	errors: number;
	error?: string;
}

export interface TraktPollerDeps {
	getSettings: () => TraktSettings;
	saveSettings: () => Promise<void>;
	client: Pick<TraktClient, "getLastActivities" | "getHistorySince">;
	reconciler: Pick<TraktReconciler, "beginBatch" | "reconcileEvent" | "finishBatch">;
	now?: () => number;
	yieldToUi?: () => Promise<void>;
	storage?: LocalStorageLike | null;
}

function defaultYield(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function hasTimestampAdvanced(remote: string | null, stored: string | null): boolean {
	if (!remote) return false;
	if (!stored) return true;
	const remoteMs = Date.parse(remote);
	const storedMs = Date.parse(stored);
	if (Number.isNaN(remoteMs) || Number.isNaN(storedMs)) {
		return remote !== stored;
	}
	return remoteMs > storedMs;
}

export function computeStartAtWithOverlap(cursorIso: string, overlapMs: number = CURSOR_OVERLAP_MS): string {
	const parsed = Date.parse(cursorIso);
	if (Number.isNaN(parsed)) {
		return cursorIso;
	}
	return new Date(Math.max(0, parsed - overlapMs)).toISOString();
}

export function appendSeenHistoryId(seenIds: number[], id: number, maxSize: number = MAX_SEEN_HISTORY_IDS): number[] {
	const next = [...seenIds, id];
	if (next.length > maxSize) {
		return next.slice(next.length - maxSize);
	}
	return next;
}

/**
 * Incremental Trakt watch-history poller with an in-memory single-flight mutex,
 * last_activities early-exit gate, 60-second overlap deduplication, and
 * per-event checkpointing.
 */
export class TraktPoller {
	private isSyncing = false;
	private readonly now: () => number;
	private readonly yieldToUi: () => Promise<void>;

	constructor(private readonly deps: TraktPollerDeps) {
		this.now = deps.now ?? (() => Date.now());
		this.yieldToUi = deps.yieldToUi ?? defaultYield;
	}

	get syncing(): boolean {
		return this.isSyncing;
	}

	isConnected(): boolean {
		const settings = this.deps.getSettings();
		return Boolean(settings.clientId.trim() && settings.tokens?.accessToken);
	}

	/**
	 * Runs a background poll only if this device has opted into auto-polling,
	 * Trakt is connected, and the configured poll interval has elapsed.
	 */
	async maybeAutoPoll(): Promise<TraktSyncResult | null> {
		const storage = this.deps.storage !== undefined ? this.deps.storage : getDefaultStorage();
		if (!isDeviceAutoPollEnabled(storage)) return null;
		if (!this.isConnected() || this.isSyncing) return null;

		const settings = this.deps.getSettings();
		const intervalMs = Math.max(5, settings.pollIntervalMinutes) * 60_000;
		const lastSync = settings.state.lastSuccessfulSyncAt;
		if (lastSync !== null && this.now() - lastSync < intervalMs) {
			return null;
		}

		return this.syncNow();
	}

	async syncNow(options: TraktSyncOptions = {}): Promise<TraktSyncResult> {
		if (this.isSyncing) {
			return { status: "already_running", processed: 0, skipped: 0, errors: 0 };
		}
		if (!this.isConnected()) {
			return { status: "not_connected", processed: 0, skipped: 0, errors: 0 };
		}

		this.isSyncing = true;
		let processed = 0;
		let skipped = 0;
		let errors = 0;
		let batchStarted = false;

		const settings = this.deps.getSettings();
		const state = settings.state;

		try {
			const activities = await this.deps.client.getLastActivities();
			const remoteMoviesAt = activities.movies?.watched_at ?? null;
			const remoteEpisodesAt = activities.episodes?.watched_at ?? null;

			const isForcedOrBackfill = Boolean(options.force || options.backfillStartAt);
			const moviesChanged = hasTimestampAdvanced(remoteMoviesAt, state.lastMoviesWatchedAt);
			const episodesChanged = hasTimestampAdvanced(remoteEpisodesAt, state.lastEpisodesWatchedAt);

			if (!isForcedOrBackfill && !moviesChanged && !episodesChanged) {
				state.lastSuccessfulSyncAt = this.now();
				state.lastError = null;
				await this.deps.saveSettings();
				return { status: "no_changes", processed: 0, skipped: 0, errors: 0 };
			}

			let startAt: string;
			if (options.backfillStartAt) {
				startAt = options.backfillStartAt;
			} else if (state.historyCursor) {
				startAt = computeStartAtWithOverlap(state.historyCursor, CURSOR_OVERLAP_MS);
			} else {
				startAt = new Date(this.now()).toISOString();
				state.historyCursor = startAt;
			}

			const rawEvents = await this.deps.client.getHistorySince(startAt);
			// Trakt returns newest-first; reverse to chronological oldest -> newest
			// so date_started, status transitions, and checkpointing advance cleanly.
			const chronological: TraktHistoryItem[] = [...rawEvents].reverse();

			const seenSet = new Set<number>(state.seenHistoryIds);
			this.deps.reconciler.beginBatch();
			batchStarted = true;

			for (let i = 0; i < chronological.length; i++) {
				const item = chronological[i];
				if (seenSet.has(item.id)) {
					skipped += 1;
					continue;
				}

				const result = await this.deps.reconciler.reconcileEvent(item, {
					autoCreateMissingNotes: settings.autoCreateMissingNotes,
				});

				if (result.status === "skipped") {
					skipped += 1;
				} else {
					processed += 1;
				}

				if (item.watched_at && (!state.historyCursor || item.watched_at > state.historyCursor)) {
					state.historyCursor = item.watched_at;
				}
				state.seenHistoryIds = appendSeenHistoryId(state.seenHistoryIds, item.id, MAX_SEEN_HISTORY_IDS);
				seenSet.add(item.id);

				// Checkpoint after each event so partial failures resume cleanly.
				await this.deps.saveSettings();

				if (chronological.length > 1) {
					await this.yieldToUi();
				}
			}

			this.deps.reconciler.finishBatch();
			batchStarted = false;

			if (remoteMoviesAt) state.lastMoviesWatchedAt = remoteMoviesAt;
			if (remoteEpisodesAt) state.lastEpisodesWatchedAt = remoteEpisodesAt;
			state.lastSuccessfulSyncAt = this.now();
			state.lastError = null;
			await this.deps.saveSettings();

			return { status: "synced", processed, skipped, errors };
		} catch (err) {
			if (batchStarted) {
				this.deps.reconciler.finishBatch();
			}
			const message = (err as Error).message || "Unknown Trakt sync error";
			state.lastError = message;
			try {
				await this.deps.saveSettings();
			} catch {
				// Avoid masking the original sync error.
			}
			return { status: "error", processed, skipped, errors: errors + 1, error: message };
		} finally {
			this.isSyncing = false;
		}
	}
}
