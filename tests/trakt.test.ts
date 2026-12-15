import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { TraktAuthError, TraktAuthManager, TRAKT_AUTH_HOST } from "../src/trakt/auth";
import { TraktApiError, TraktClient, TRAKT_API_HOST } from "../src/trakt/client";
import {
	appendSeenHistoryId,
	computeStartAtWithOverlap,
	isDeviceAutoPollEnabled,
	MAX_SEEN_HISTORY_IDS,
	setDeviceAutoPollEnabled,
	TraktPoller,
} from "../src/trakt/poller";
import { TraktReconciler, type TraktReconcilerAdapter } from "../src/trakt/reconciler";
import {
	mergeTraktSettings,
	type TraktHistoryItem,
	type TraktHttpRequest,
	type TraktHttpResponse,
	type TraktSettings,
} from "../src/trakt/types";

function makeResponse(
	status: number,
	json: unknown,
	headers: Record<string, string> = {}
): TraktHttpResponse {
	return {
		status,
		headers,
		text: typeof json === "string" ? json : JSON.stringify(json),
		json,
	};
}

function makeSettings(overrides: Partial<TraktSettings> = {}): TraktSettings {
	return mergeTraktSettings({
		clientId: "test-client-id",
		clientSecret: "",
		pollIntervalMinutes: 15,
		autoCreateMissingNotes: true,
		tokens: {
			accessToken: "access-1",
			refreshToken: "refresh-1",
			expiresAt: Date.now() + 3600_000,
		},
		...overrides,
	});
}

describe("TraktAuthManager", () => {
	it("uses single-flight mutex for concurrent token refreshes and persists rotated tokens before resolving", async () => {
		const nowMs = 1_700_000_000_000;
		const settings = makeSettings({
			clientSecret: "top-secret",
			tokens: {
				accessToken: "expiring-token",
				refreshToken: "refresh-1",
				expiresAt: nowMs + 60_000, // within 5-minute buffer
			},
		});

		const requests: TraktHttpRequest[] = [];
		const events: string[] = [];
		let saveCount = 0;

		const auth = new TraktAuthManager({
			getSettings: () => settings,
			saveSettings: async () => {
				saveCount += 1;
				events.push("saved");
			},
			now: () => nowMs,
			request: async (req) => {
				requests.push(req);
				await new Promise((r) => setTimeout(r, 15));
				events.push("http_done");
				return makeResponse(200, {
					access_token: "access-2",
					refresh_token: "refresh-2",
					token_type: "bearer",
					expires_in: 7200,
					scope: "public",
					created_at: Math.floor(nowMs / 1000),
				});
			},
		});

		const [t1, t2, t3] = await Promise.all([
			auth.getValidAccessToken(),
			auth.getValidAccessToken(),
			auth.getValidAccessToken(),
		]);

		assert.equal(t1, "access-2");
		assert.equal(t2, "access-2");
		assert.equal(t3, "access-2");
		assert.equal(requests.length, 1, "only one refresh HTTP call should fire");
		assert.equal(requests[0].url, `${TRAKT_AUTH_HOST}/oauth/token`);
		assert.equal(requests[0].throw, false);
		const body = JSON.parse(requests[0].body!);
		assert.equal(body.client_secret, "top-secret");
		assert.equal(saveCount, 1);
		assert.deepEqual(events, ["http_done", "saved"]);
		assert.equal(settings.tokens?.refreshToken, "refresh-2");
		assert.equal(settings.tokens?.expiresAt, (Math.floor(nowMs / 1000) + 7200) * 1000);
	});

	it("clears tokens, records error, and notifies user on 400 invalid_grant", async () => {
		const nowMs = 1_700_000_000_000;
		const settings = makeSettings({
			tokens: {
				accessToken: "expired",
				refreshToken: "bad-refresh",
				expiresAt: nowMs - 1000,
			},
		});

		const notices: string[] = [];
		let saved = false;
		const requests: TraktHttpRequest[] = [];

		const auth = new TraktAuthManager({
			getSettings: () => settings,
			saveSettings: async () => {
				saved = true;
			},
			notify: (msg) => notices.push(msg),
			now: () => nowMs,
			request: async (req) => {
				requests.push(req);
				return makeResponse(400, {
					error: "invalid_grant",
					error_description: "The provided authorization grant is invalid",
				});
			},
		});

		await assert.rejects(
			() => auth.getValidAccessToken(),
			(err: unknown) => err instanceof TraktAuthError && err.oauthError === "invalid_grant"
		);

		assert.equal(settings.tokens, null);
		assert.equal(saved, true);
		assert.ok(settings.state.lastError?.includes("invalid_grant"));
		assert.equal(notices.length, 1);
		const body = JSON.parse(requests[0].body!);
		assert.equal("client_secret" in body, false, "empty client_secret should be omitted");
	});
});

describe("TraktClient", () => {
	it("traverses paginated history using x-pagination-page-count and stops on empty array", async () => {
		const calls: TraktHttpRequest[] = [];
		const client = new TraktClient({
			getClientId: () => "cid-123",
			getAccessToken: async () => "tok-abc",
			pluginVersion: "1.2.0",
			request: async (req) => {
				calls.push(req);
				if (req.url.includes("page=1")) {
					return makeResponse(
						200,
						[{ id: 102, watched_at: "2026-01-02T10:00:00.000Z", action: "watch", type: "movie" }],
						{ "X-Pagination-Page-Count": "2" }
					);
				}
				return makeResponse(
					200,
					[{ id: 101, watched_at: "2026-01-01T10:00:00.000Z", action: "watch", type: "movie" }],
					{ "x-pagination-page-count": "2" }
				);
			},
		});

		const items = await client.getHistorySince("2026-01-01T00:00:00.000Z", 100);
		assert.equal(items.length, 2);
		assert.equal(calls.length, 2);
		assert.ok(calls[0].url.startsWith(`${TRAKT_API_HOST}/sync/history?`));
		assert.ok(calls[0].url.includes("page=1"));
		assert.ok(calls[0].url.includes("limit=100"));
		assert.equal(calls[0].headers?.["trakt-api-version"], "2");
		assert.equal(calls[0].headers?.["trakt-api-key"], "cid-123");
		assert.equal(calls[0].headers?.Authorization, "Bearer tok-abc");
		assert.equal(calls[0].headers?.["User-Agent"], "marathoner-trakt-sync/1.2.0");

		// Also verify empty-array stop when x-pagination-page-count is omitted.
		let pageCalls = 0;
		const clientNoHeader = new TraktClient({
			getClientId: () => "cid-123",
			getAccessToken: async () => "tok-abc",
			pluginVersion: "1.2.0",
			request: async () => {
				pageCalls += 1;
				if (pageCalls === 1) {
					return makeResponse(200, [{ id: 1, watched_at: "2026-01-01T00:00:00Z", action: "watch", type: "movie" }]);
				}
				return makeResponse(200, []);
			},
		});
		const itemsNoHeader = await clientNoHeader.getHistorySince("2026-01-01T00:00:00Z");
		assert.equal(itemsNoHeader.length, 1);
		assert.equal(pageCalls, 2);
	});

	it("retries HTTP 429 using Retry-After and fallback exponential backoff, capped at 3 retries", async () => {
		const sleeps: number[] = [];
		let attempts = 0;

		const client = new TraktClient({
			getClientId: () => "cid-123",
			getAccessToken: async () => "tok-abc",
			pluginVersion: "1.2.0",
			sleep: async (ms) => {
				sleeps.push(ms);
			},
			random: () => 0.5,
			request: async () => {
				attempts += 1;
				if (attempts === 1) {
					return makeResponse(429, {}, { "Retry-After": "2" });
				}
				if (attempts === 2) {
					return makeResponse(429, {}, {}); // omitted Retry-After -> backoff + jitter
				}
				return makeResponse(200, { movies: { watched_at: "2026-01-01T00:00:00Z" } });
			},
		});

		const res = await client.getLastActivities();
		assert.equal(res.movies?.watched_at, "2026-01-01T00:00:00Z");
		assert.equal(attempts, 3);
		assert.deepEqual(sleeps, [2000, 2250]); // 2s from Retry-After, then 1000*2^1 + 0.5*500

		// Exhausting 3 retries throws TraktApiError(429)
		let failAttempts = 0;
		const always429 = new TraktClient({
			getClientId: () => "cid-123",
			getAccessToken: async () => "tok-abc",
			pluginVersion: "1.2.0",
			sleep: async () => {},
			request: async () => {
				failAttempts += 1;
				return makeResponse(429, {});
			},
		});
		await assert.rejects(
			() => always429.getLastActivities(),
			(err: unknown) => err instanceof TraktApiError && err.status === 429
		);
		assert.equal(failAttempts, 4); // 1 initial + 3 retries
	});
});

describe("TraktPoller", () => {
	it("exits early when /sync/last_activities timestamps have not advanced", async () => {
		const settings = makeSettings({
			state: {
				lastMoviesWatchedAt: "2026-05-01T12:00:00.000Z",
				lastEpisodesWatchedAt: "2026-05-01T12:00:00.000Z",
				historyCursor: "2026-05-01T12:00:00.000Z",
				seenHistoryIds: [],
				lastSuccessfulSyncAt: null,
				lastError: null,
			},
		});

		let historyCalled = false;
		const poller = new TraktPoller({
			getSettings: () => settings,
			saveSettings: async () => {},
			now: () => 1_700_000_000_000,
			client: {
				getLastActivities: async () => ({
					movies: { watched_at: "2026-05-01T12:00:00.000Z" },
					episodes: { watched_at: "2026-05-01T12:00:00.000Z" },
				}),
				getHistorySince: async () => {
					historyCalled = true;
					return [];
				},
			},
			reconciler: {
				beginBatch: () => {},
				reconcileEvent: async () => ({ status: "updated" }),
				finishBatch: () => {},
			},
		});

		const result = await poller.syncNow();
		assert.equal(result.status, "no_changes");
		assert.equal(historyCalled, false);
		assert.equal(settings.state.lastSuccessfulSyncAt, 1_700_000_000_000);
	});

	it("reverses history to chronological order, applies 60s overlap dedup via seenHistoryIds, and trims ring buffer to 500", async () => {
		const initialSeen = Array.from({ length: MAX_SEEN_HISTORY_IDS }, (_, i) => i + 1);
		const settings = makeSettings({
			state: {
				lastMoviesWatchedAt: "2026-05-01T10:00:00.000Z",
				lastEpisodesWatchedAt: null,
				historyCursor: "2026-05-01T10:00:00.000Z",
				seenHistoryIds: initialSeen,
				lastSuccessfulSyncAt: null,
				lastError: null,
			},
		});

		let requestedStartAt = "";
		const reconciledIds: number[] = [];
		let finishCalls = 0;

		const poller = new TraktPoller({
			getSettings: () => settings,
			saveSettings: async () => {},
			yieldToUi: async () => {},
			now: () => 1_700_000_123_000,
			client: {
				getLastActivities: async () => ({
					movies: { watched_at: "2026-05-01T11:00:00.000Z" },
					episodes: { watched_at: null },
				}),
				getHistorySince: async (startAt) => {
					requestedStartAt = startAt;
					// Trakt returns newest-first: 9002 (newest), 9001 (new), 500 (already seen in 60s overlap)
					return [
						{ id: 9002, watched_at: "2026-05-01T11:00:00.000Z", action: "watch", type: "movie" },
						{ id: 9001, watched_at: "2026-05-01T10:30:00.000Z", action: "watch", type: "movie" },
						{ id: 500, watched_at: "2026-05-01T09:59:30.000Z", action: "watch", type: "movie" },
					];
				},
			},
			reconciler: {
				beginBatch: () => {},
				reconcileEvent: async (item) => {
					reconciledIds.push(item.id);
					return { status: "updated" };
				},
				finishBatch: () => {
					finishCalls += 1;
				},
			},
		});

		const result = await poller.syncNow();
		assert.equal(result.status, "synced");
		assert.equal(requestedStartAt, computeStartAtWithOverlap("2026-05-01T10:00:00.000Z", 60_000));
		assert.equal(requestedStartAt, "2026-05-01T09:59:00.000Z");
		assert.deepEqual(reconciledIds, [9001, 9002], "events must be processed oldest -> newest and skip seen IDs");
		assert.equal(result.processed, 2);
		assert.equal(result.skipped, 1);
		assert.equal(finishCalls, 1);
		assert.equal(settings.state.historyCursor, "2026-05-01T11:00:00.000Z");
		assert.equal(settings.state.seenHistoryIds.length, MAX_SEEN_HISTORY_IDS);
		assert.equal(settings.state.seenHistoryIds[0], 3);
		assert.equal(settings.state.seenHistoryIds[MAX_SEEN_HISTORY_IDS - 1], 9002);

		// Unit check ring buffer helper directly
		const trimmed = appendSeenHistoryId([1, 2, 3], 4, 3);
		assert.deepEqual(trimmed, [2, 3, 4]);
	});

	it("respects device-local auto-poll flag", () => {
		const map = new Map<string, string>();
		const mockStorage = {
			getItem: (k: string) => map.get(k) ?? null,
			setItem: (k: string, v: string) => {
				map.set(k, v);
			},
		};
		assert.equal(isDeviceAutoPollEnabled(mockStorage), false);
		setDeviceAutoPollEnabled(true, mockStorage);
		assert.equal(isDeviceAutoPollEnabled(mockStorage), true);
		setDeviceAutoPollEnabled(false, mockStorage);
		assert.equal(isDeviceAutoPollEnabled(mockStorage), false);
	});
});

describe("TraktReconciler", () => {
	it("reconciles existing movie, creates missing show via IMDb fallback, hydrates episodes, and auto-completes TV show", async () => {
		const files = new Map<string, Record<string, unknown>>([
			[
				"Marathoner/Movies/Dune (2021).md",
				{
					tmdb_id: 438631,
					type: "movie",
					title: "Dune",
					status: "planned",
					date_started: null,
					date_completed: null,
					date_last_watched: null,
					date_modified: "2026-01-01T00:00:00.000Z",
				},
			],
		]);

		const logs: string[] = [];
		const refreshedBatches: Set<string>[] = [];
		let hydratedCalls = 0;

		const adapter: TraktReconcilerAdapter<{ path: string }> = {
			getLibraryEntries: () => [
				{
					file: { path: "Marathoner/Movies/Dune (2021).md" },
					frontmatter: { tmdb_id: 438631, type: "movie", title: "Dune", total_episodes: null },
				},
			],
			findByImdbId: async (imdbId, type) => {
				if (imdbId === "tt9999999" && type === "tv") return 777;
				return null;
			},
			matchFallback: async () => null,
			createTitleNote: async (tmdbId, type) => {
				const path = `Marathoner/TV Shows/MiniSeries (${tmdbId}).md`;
				files.set(path, {
					tmdb_id: tmdbId,
					type,
					title: "MiniSeries",
					status: "planned",
					watched: {},
					total_episodes: 2,
					date_started: null,
					date_completed: null,
					date_last_watched: null,
					date_modified: "2026-01-01T00:00:00.000Z",
				});
				return { path };
			},
			processFrontMatter: async (file, mutate) => {
				const fm = files.get(file.path);
				if (!fm) throw new Error(`Missing mock file: ${file.path}`);
				mutate(fm);
			},
			ensureEpisodesCached: async () => {
				hydratedCalls += 1;
				return 2;
			},
			logAction: async (msg) => {
				logs.push(msg);
			},
			refreshViews: (paths) => {
				refreshedBatches.push(paths);
			},
			nowIso: () => "2026-05-02T00:00:00.000Z",
		};

		const reconciler = new TraktReconciler(adapter);
		reconciler.beginBatch();

		const movieEvent: TraktHistoryItem = {
			id: 1,
			watched_at: "2026-05-01T20:00:00.000Z",
			action: "watch",
			type: "movie",
			movie: { title: "Dune", year: 2021, ids: { tmdb: 438631 } },
		};
		const ep1: TraktHistoryItem = {
			id: 2,
			watched_at: "2026-05-01T21:00:00.000Z",
			action: "watch",
			type: "episode",
			show: { title: "MiniSeries", year: 2025, ids: { tmdb: null, imdb: "tt9999999" } },
			episode: { season: 1, number: 1 },
		};
		const ep2: TraktHistoryItem = {
			id: 3,
			watched_at: "2026-05-01T22:00:00.000Z",
			action: "watch",
			type: "episode",
			show: { title: "MiniSeries", year: 2025, ids: { tmdb: 777 } },
			episode: { season: 1, number: 2 },
		};
		const specialEp: TraktHistoryItem = {
			id: 4,
			watched_at: "2026-05-01T22:30:00.000Z",
			action: "watch",
			type: "episode",
			show: { title: "MiniSeries", year: 2025, ids: { tmdb: 777 } },
			episode: { season: 0, number: 1 },
		};

		const r1 = await reconciler.reconcileEvent(movieEvent, { autoCreateMissingNotes: true });
		const r2 = await reconciler.reconcileEvent(ep1, { autoCreateMissingNotes: true });
		const r3 = await reconciler.reconcileEvent(ep2, { autoCreateMissingNotes: true });
		const r4 = await reconciler.reconcileEvent(specialEp, { autoCreateMissingNotes: true });
		reconciler.finishBatch();

		assert.equal(r1.status, "updated");
		assert.equal(r2.status, "created_and_updated");
		assert.equal(r3.status, "updated");
		assert.equal(r4.status, "skipped");
		assert.equal(r4.reason, "special_episode");

		const movieFm = files.get("Marathoner/Movies/Dune (2021).md")!;
		assert.equal(movieFm.status, "completed");
		assert.equal(movieFm.date_completed, "2026-05-01");
		assert.equal(movieFm.date_last_watched, "2026-05-01T20:00:00.000Z");

		const tvFm = files.get("Marathoner/TV Shows/MiniSeries (777).md")!;
		assert.deepEqual(tvFm.watched, { 1: [1, 2] });
		assert.equal(tvFm.status, "completed");
		assert.equal(tvFm.date_started, "2026-05-01");
		assert.equal(tvFm.date_completed, "2026-05-01");
		assert.equal(tvFm.date_last_watched, "2026-05-01T22:00:00.000Z");

		assert.equal(hydratedCalls, 1, "show episode cache should be hydrated once per batch");
		assert.equal(logs.length, 3);
		assert.equal(refreshedBatches.length, 1, "views should refresh once at batch completion");
		assert.equal(refreshedBatches[0].size, 2);
	});
});
