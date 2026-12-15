export interface TraktTokens {
	accessToken: string;
	refreshToken: string;
	/** Epoch milliseconds computed from (created_at + expires_in) * 1000. */
	expiresAt: number;
}

export interface TraktSyncState {
	lastMoviesWatchedAt: string | null;
	lastEpisodesWatchedAt: string | null;
	historyCursor: string | null;
	seenHistoryIds: number[];
	lastSuccessfulSyncAt: number | null;
	lastError: string | null;
}

export interface TraktSettings {
	enabled: boolean;
	clientId: string;
	clientSecret: string;
	pollIntervalMinutes: number;
	autoCreateMissingNotes: boolean;
	tokens: TraktTokens | null;
	state: TraktSyncState;
}

export const DEFAULT_TRAKT_SYNC_STATE: TraktSyncState = {
	lastMoviesWatchedAt: null,
	lastEpisodesWatchedAt: null,
	historyCursor: null,
	seenHistoryIds: [],
	lastSuccessfulSyncAt: null,
	lastError: null,
};

export const DEFAULT_TRAKT_SETTINGS: TraktSettings = {
	enabled: false,
	clientId: "",
	clientSecret: "",
	pollIntervalMinutes: 15,
	autoCreateMissingNotes: true,
	tokens: null,
	state: { ...DEFAULT_TRAKT_SYNC_STATE, seenHistoryIds: [] },
};

/**
 * Safely merges persisted plugin data with Trakt defaults so existing installs
 * upgrading to this version get a complete nested TraktSettings object.
 */
export function mergeTraktSettings(raw?: Partial<TraktSettings> | null): TraktSettings {
	const mergedState: TraktSyncState = {
		...DEFAULT_TRAKT_SYNC_STATE,
		...(raw?.state ?? {}),
		seenHistoryIds: Array.isArray(raw?.state?.seenHistoryIds)
			? raw.state.seenHistoryIds.filter((id): id is number => typeof id === "number")
			: [],
	};

	const pollInterval =
		typeof raw?.pollIntervalMinutes === "number" && Number.isFinite(raw.pollIntervalMinutes)
			? Math.max(5, Math.floor(raw.pollIntervalMinutes))
			: DEFAULT_TRAKT_SETTINGS.pollIntervalMinutes;

	return {
		...DEFAULT_TRAKT_SETTINGS,
		...(raw ?? {}),
		pollIntervalMinutes: pollInterval,
		tokens: raw?.tokens ? { ...raw.tokens } : null,
		state: mergedState,
	};
}

export interface TraktDeviceCodeResponse {
	device_code: string;
	user_code: string;
	verification_url: string;
	expires_in: number;
	interval: number;
}

export interface TraktTokenResponse {
	access_token: string;
	token_type: string;
	expires_in: number;
	refresh_token: string;
	scope: string;
	created_at: number;
}

export interface TraktOAuthErrorResponse {
	error?: string;
	error_description?: string;
}

export interface TraktLastActivitiesResponse {
	all?: string;
	movies?: {
		watched_at?: string | null;
		[key: string]: unknown;
	};
	episodes?: {
		watched_at?: string | null;
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

export interface TraktIds {
	trakt?: number;
	slug?: string;
	imdb?: string | null;
	tmdb?: number | null;
	tvdb?: number | null;
}

export interface TraktMovie {
	title: string;
	year: number | null;
	ids: TraktIds;
}

export interface TraktShow {
	title: string;
	year: number | null;
	ids: TraktIds;
}

export interface TraktEpisode {
	season: number;
	number: number;
	title?: string;
	ids?: TraktIds;
}

export interface TraktHistoryItem {
	id: number;
	watched_at: string;
	action: string;
	type: "movie" | "episode" | string;
	movie?: TraktMovie;
	show?: TraktShow;
	episode?: TraktEpisode;
}

/** Minimal request/response contract matching Obsidian's requestUrl({ throw: false }). */
export interface TraktHttpRequest {
	url: string;
	method: string;
	headers?: Record<string, string>;
	body?: string;
	throw: false;
}

export interface TraktHttpResponse {
	status: number;
	headers: Record<string, string>;
	text: string;
	json: unknown;
}

export type TraktHttpClient = (request: TraktHttpRequest) => Promise<TraktHttpResponse>;
