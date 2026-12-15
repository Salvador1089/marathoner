import type { App, TFile } from "obsidian";
import type MarathonerPlugin from "../main";
import { addTitleFromTmdb } from "../add-title";
import { cacheAllSeasons } from "../episodes-cache";
import { matchImportItem } from "../migrate/match";
import {
	applyTvCompletionRule,
	type MediaType,
	type TitleFrontmatter,
	type WatchedMap,
} from "../models/title";
import { getLibraryEntries, readEpisodesCache } from "../notes";
import { enrichmentFromTv } from "../tmdb/enrichment";
import { VIEW_TYPE_DETAIL } from "../views/detail-view";
import { VIEW_TYPE_LOG } from "../views/log-view";
import type { TraktHistoryItem } from "./types";

export interface VaultFileRef {
	path: string;
}

export interface LibraryEntryRef<TFileRef extends VaultFileRef = VaultFileRef> {
	file: TFileRef;
	frontmatter: Pick<TitleFrontmatter, "tmdb_id" | "type" | "title" | "total_episodes">;
}

export interface ReconcileEventResult {
	status: "updated" | "created_and_updated" | "skipped";
	reason?: string;
	filePath?: string;
}

export interface TraktReconcilerAdapter<TFileRef extends VaultFileRef = VaultFileRef> {
	getLibraryEntries: () => LibraryEntryRef<TFileRef>[];
	findByImdbId: (imdbId: string, type: MediaType) => Promise<number | null>;
	matchFallback: (item: {
		title: string;
		year: string | null;
		type: MediaType;
		imdbId: string | null;
	}) => Promise<number | null>;
	createTitleNote: (tmdbId: number, type: MediaType) => Promise<TFileRef>;
	processFrontMatter: (file: TFileRef, mutate: (fm: Record<string, unknown>) => void) => Promise<void>;
	ensureEpisodesCached: (file: TFileRef, tmdbId: number) => Promise<number | null>;
	logAction: (message: string) => Promise<void>;
	refreshViews?: (modifiedPaths: Set<string>) => void;
	nowIso?: () => string;
}

function pad2(n: number): string {
	return n.toString().padStart(2, "0");
}

function dateOnly(iso: string | null | undefined): string | null {
	if (!iso) return null;
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function isNewerIso(candidate: string, current: unknown): boolean {
	if (typeof current !== "string" || !current) return true;
	const candTime = Date.parse(candidate);
	const currTime = Date.parse(current);
	if (Number.isNaN(candTime)) return false;
	if (Number.isNaN(currTime)) return true;
	return candTime > currTime;
}

function indexKey(type: MediaType, tmdbId: number): string {
	return `${type}:${tmdbId}`;
}

/**
 * Reconciles individual Trakt watch-history events into Marathoner title notes,
 * reusing Marathoner's note creation, TMDB enrichment, episode cache, and
 * activity log pipelines.
 */
export class TraktReconciler<TFileRef extends VaultFileRef = VaultFileRef> {
	private index = new Map<string, TFileRef>();
	private hydratedShows = new Set<number>();
	private cachedTotalEpisodes = new Map<number, number>();
	private modifiedPaths = new Set<string>();
	private batchActive = false;

	constructor(private readonly adapter: TraktReconcilerAdapter<TFileRef>) {}

	/** Builds the in-memory vault index once per sync batch. */
	beginBatch(): void {
		this.index.clear();
		this.hydratedShows.clear();
		this.cachedTotalEpisodes.clear();
		this.modifiedPaths.clear();

		for (const entry of this.adapter.getLibraryEntries()) {
			this.index.set(indexKey(entry.frontmatter.type, entry.frontmatter.tmdb_id), entry.file);
			if (entry.frontmatter.type === "tv" && typeof entry.frontmatter.total_episodes === "number") {
				this.cachedTotalEpisodes.set(entry.frontmatter.tmdb_id, entry.frontmatter.total_episodes);
			}
		}
		this.batchActive = true;
	}

	/** Triggers UI refreshes once at the end of a sync batch. */
	finishBatch(): void {
		if (this.modifiedPaths.size > 0) {
			this.adapter.refreshViews?.(new Set(this.modifiedPaths));
		}
		this.batchActive = false;
	}

	private async resolveTmdbId(
		type: MediaType,
		rawTmdbId: number | null | undefined,
		imdbId: string | null | undefined,
		title: string,
		year: number | null | undefined
	): Promise<number | null> {
		if (typeof rawTmdbId === "number" && rawTmdbId > 0) {
			return rawTmdbId;
		}

		if (imdbId) {
			const fromImdb = await this.adapter.findByImdbId(imdbId, type);
			if (fromImdb !== null) return fromImdb;
		}

		return this.adapter.matchFallback({
			title,
			year: year ? String(year) : null,
			type,
			imdbId: imdbId ?? null,
		});
	}

	async reconcileEvent(
		item: TraktHistoryItem,
		options: { autoCreateMissingNotes: boolean }
	): Promise<ReconcileEventResult> {
		if (!this.batchActive) {
			this.beginBatch();
		}

		if (item.type === "movie" && item.movie) {
			return this.reconcileMovie(item, options.autoCreateMissingNotes);
		}
		if (item.type === "episode" && item.show && item.episode) {
			return this.reconcileEpisode(item, options.autoCreateMissingNotes);
		}

		return { status: "skipped", reason: "unsupported_type" };
	}

	private async reconcileMovie(
		item: TraktHistoryItem,
		autoCreateMissingNotes: boolean
	): Promise<ReconcileEventResult> {
		const movie = item.movie!;
		const tmdbId = await this.resolveTmdbId("movie", movie.ids?.tmdb, movie.ids?.imdb, movie.title, movie.year);
		if (tmdbId === null) {
			return { status: "skipped", reason: "unmatched_tmdb_id" };
		}

		const key = indexKey("movie", tmdbId);
		let file = this.index.get(key);
		let created = false;

		if (!file) {
			if (!autoCreateMissingNotes) {
				return { status: "skipped", reason: "note_missing" };
			}
			file = await this.adapter.createTitleNote(tmdbId, "movie");
			this.index.set(key, file);
			created = true;
		}

		const watchedIso = item.watched_at;
		const watchedDate = dateOnly(watchedIso);
		const nowIso = this.adapter.nowIso ? this.adapter.nowIso() : new Date().toISOString();
		let titleForLog = movie.title;
		let changed = created;

		await this.adapter.processFrontMatter(file, (fm) => {
			if (typeof fm.title === "string" && fm.title) {
				titleForLog = fm.title;
			}
			const wasCompleted = fm.status === "completed";
			if (!wasCompleted) {
				fm.status = "completed";
				changed = true;
			}
			if (watchedIso && isNewerIso(watchedIso, fm.date_last_watched)) {
				fm.date_last_watched = watchedIso;
				changed = true;
			}
			if (watchedDate) {
				if (!fm.date_started) {
					fm.date_started = watchedDate;
					changed = true;
				}
				if (!fm.date_completed || !wasCompleted) {
					fm.date_completed = watchedDate;
					changed = true;
				}
			}
			if (changed) {
				fm.date_modified = nowIso;
			}
		});

		this.modifiedPaths.add(file.path);

		if (changed) {
			const dateSuffix = watchedDate ? ` (${watchedDate})` : "";
			await this.adapter.logAction(`"${titleForLog}" marked watched via Trakt${dateSuffix}.`);
		}

		return {
			status: created ? "created_and_updated" : "updated",
			filePath: file.path,
		};
	}

	private async reconcileEpisode(
		item: TraktHistoryItem,
		autoCreateMissingNotes: boolean
	): Promise<ReconcileEventResult> {
		const show = item.show!;
		const episode = item.episode!;

		// Marathoner deliberately excludes Season 0 (Specials) from episodes-cache
		// and total_episodes so completion percentages remain accurate.
		if (episode.season <= 0 || episode.number <= 0) {
			return { status: "skipped", reason: "special_episode" };
		}

		const tmdbId = await this.resolveTmdbId("tv", show.ids?.tmdb, show.ids?.imdb, show.title, show.year);
		if (tmdbId === null) {
			return { status: "skipped", reason: "unmatched_tmdb_id" };
		}

		const key = indexKey("tv", tmdbId);
		let file = this.index.get(key);
		let created = false;

		if (!file) {
			if (!autoCreateMissingNotes) {
				return { status: "skipped", reason: "note_missing" };
			}
			file = await this.adapter.createTitleNote(tmdbId, "tv");
			this.index.set(key, file);
			created = true;
		}

		if (!this.hydratedShows.has(tmdbId)) {
			const hydratedTotal = await this.adapter.ensureEpisodesCached(file, tmdbId);
			if (hydratedTotal !== null && hydratedTotal > 0) {
				this.cachedTotalEpisodes.set(tmdbId, hydratedTotal);
			}
			this.hydratedShows.add(tmdbId);
		}

		const watchedIso = item.watched_at;
		const watchedDate = dateOnly(watchedIso);
		const nowIso = this.adapter.nowIso ? this.adapter.nowIso() : new Date().toISOString();
		let titleForLog = show.title;
		let episodeNewlyMarked = false;
		let changed = created;

		await this.adapter.processFrontMatter(file, (fm) => {
			if (typeof fm.title === "string" && fm.title) {
				titleForLog = fm.title;
			}

			const existingWatched: WatchedMap = { ...((fm.watched as WatchedMap | undefined) ?? {}) };
			const seasonEps = new Set<number>(existingWatched[episode.season] ?? []);
			if (!seasonEps.has(episode.number)) {
				seasonEps.add(episode.number);
				existingWatched[episode.season] = Array.from(seasonEps).sort((a, b) => a - b);
				fm.watched = existingWatched;
				episodeNewlyMarked = true;
				changed = true;
			}

			if (!fm.status || fm.status === "planned") {
				fm.status = "watching";
				changed = true;
			}

			if (watchedDate && !fm.date_started) {
				fm.date_started = watchedDate;
				changed = true;
			}

			if (watchedIso && isNewerIso(watchedIso, fm.date_last_watched)) {
				fm.date_last_watched = watchedIso;
				changed = true;
			}

			const fmTotal = typeof fm.total_episodes === "number" ? fm.total_episodes : null;
			const resolvedTotal = fmTotal ?? this.cachedTotalEpisodes.get(tmdbId) ?? null;
			if (fmTotal === null && resolvedTotal !== null) {
				fm.total_episodes = resolvedTotal;
			}

			const wasCompleted = fm.status === "completed";
			applyTvCompletionRule(fm, existingWatched, resolvedTotal);
			if (!wasCompleted && fm.status === "completed" && watchedDate) {
				fm.date_completed = watchedDate;
				changed = true;
			}

			if (changed) {
				fm.date_modified = nowIso;
			}
		});

		this.modifiedPaths.add(file.path);

		if (episodeNewlyMarked) {
			await this.adapter.logAction(
				`"${titleForLog}": S${pad2(episode.season)}E${pad2(episode.number)} marked watched via Trakt.`
			);
		}

		return {
			status: created ? "created_and_updated" : "updated",
			filePath: file.path,
		};
	}
}

/**
 * Creates a production ReconcilerAdapter backed by Obsidian's vault and
 * Marathoner's existing TMDB, episode cache, and activity log helpers.
 */
export function createObsidianReconcilerAdapter(app: App, plugin: MarathonerPlugin): TraktReconcilerAdapter<TFile> {
	return {
		getLibraryEntries: () => getLibraryEntries(app, plugin.settings.libraryFolder),

		findByImdbId: async (imdbId, type) => {
			try {
				const found = await plugin.tmdb.findByExternalId(imdbId, "imdb_id");
				if (type === "movie") {
					return found.movie_results[0]?.id ?? null;
				}
				return found.tv_results[0]?.id ?? null;
			} catch {
				return null;
			}
		},

		matchFallback: async ({ title, year, type, imdbId }) => {
			const matched = await matchImportItem(plugin.tmdb, {
				title,
				year,
				type,
				tmdbId: null,
				imdbId,
				status: null,
				rating: null,
				watchedAt: null,
			});
			return matched?.tmdbId ?? null;
		},

		createTitleNote: async (tmdbId, type) => {
			return addTitleFromTmdb(app, plugin, tmdbId, type);
		},

		processFrontMatter: async (file, mutate) => {
			await app.fileManager.processFrontMatter(file, mutate);
		},

		ensureEpisodesCached: async (file, tmdbId) => {
			const cached = await readEpisodesCache(app, file);
			if (cached.length > 0) {
				return cached.reduce((sum, season) => sum + season.episodes.length, 0);
			}
			if (!plugin.settings.tmdbApiKey) {
				return null;
			}
			try {
				const details = await plugin.tmdb.getTvShow(tmdbId);
				await cacheAllSeasons(app, plugin.tmdb, file, tmdbId, details.seasons);
				const enrichment = enrichmentFromTv(details);
				return enrichment.totalEpisodes;
			} catch {
				return null;
			}
		},

		logAction: async (message) => {
			await plugin.logAction(message);
		},

		refreshViews: (modifiedPaths) => {
			// DashboardView and WatchlistView already react to vault/metadataCache
			// events. DetailView and LogView hold in-memory state, so refresh open
			// leaves once after the entire batch finishes.
			for (const leaf of app.workspace.getLeavesOfType(VIEW_TYPE_DETAIL)) {
				const view = leaf.view;
				const state = view.getState?.() as { filePath?: string } | undefined;
				if (state?.filePath && modifiedPaths.has(state.filePath)) {
					void view.setState(state, { history: false });
				}
			}
			for (const leaf of app.workspace.getLeavesOfType(VIEW_TYPE_LOG)) {
				const view = leaf.view as unknown as { onOpen?: () => Promise<void> };
				if (typeof view.onOpen === "function") {
					void view.onOpen();
				}
			}
		},
	};
}
