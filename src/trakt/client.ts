import { requestUrl } from "obsidian";
import type {
	TraktHistoryItem,
	TraktHttpClient,
	TraktHttpResponse,
	TraktLastActivitiesResponse,
} from "./types";

export const TRAKT_API_HOST = "https://api.trakt.tv";
export const MAX_RATE_LIMIT_RETRIES = 3;
export const DEFAULT_HISTORY_PAGE_LIMIT = 100;

export class TraktApiError extends Error {
	constructor(
		message: string,
		public readonly status: number
	) {
		super(message);
		this.name = "TraktApiError";
	}
}

export interface TraktClientOptions {
	getClientId: () => string;
	getAccessToken: () => Promise<string>;
	pluginVersion: string;
	request?: TraktHttpClient;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
}

function defaultRequest(req: Parameters<TraktHttpClient>[0]): Promise<TraktHttpResponse> {
	return requestUrl(req) as Promise<TraktHttpResponse>;
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getHeaderCaseInsensitive(headers: Record<string, string> | undefined, name: string): string | null {
	if (!headers) return null;
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target) {
			return value;
		}
	}
	return null;
}

function parseRetryAfterMs(retryAfterHeader: string | null): number | null {
	if (!retryAfterHeader) return null;
	const trimmed = retryAfterHeader.trim();
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.ceil(seconds * 1000);
	}
	const dateMs = Date.parse(trimmed);
	if (!Number.isNaN(dateMs)) {
		return Math.max(0, dateMs - Date.now());
	}
	return null;
}

function parseJsonResponse<T>(response: TraktHttpResponse): T {
	if (response.json !== undefined && response.json !== null) {
		return response.json as T;
	}
	if (!response.text) {
		return [] as unknown as T;
	}
	return JSON.parse(response.text) as T;
}

/**
 * Thin Trakt Data API v2 client targeting https://api.trakt.tv.
 * Uses Obsidian's requestUrl({ throw: false }) for desktop + mobile support.
 */
export class TraktClient {
	private readonly request: TraktHttpClient;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly random: () => number;

	constructor(private readonly options: TraktClientOptions) {
		this.request = options.request ?? defaultRequest;
		this.sleep = options.sleep ?? defaultSleep;
		this.random = options.random ?? Math.random;
	}

	private async getWithRetry(pathAndQuery: string): Promise<TraktHttpResponse> {
		const clientId = this.options.getClientId().trim();
		if (!clientId) {
			throw new TraktApiError("Trakt Client ID is not configured.", 0);
		}

		for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt++) {
			const accessToken = await this.options.getAccessToken();
			const response = await this.request({
				url: `${TRAKT_API_HOST}${pathAndQuery}`,
				method: "GET",
				headers: {
					"Content-Type": "application/json",
					"trakt-api-version": "2",
					"trakt-api-key": clientId,
					Authorization: `Bearer ${accessToken}`,
					"User-Agent": `marathoner-trakt-sync/${this.options.pluginVersion}`,
				},
				throw: false,
			});

			if (response.status === 429) {
				if (attempt >= MAX_RATE_LIMIT_RETRIES) {
					throw new TraktApiError("Trakt API rate limit exceeded after retries (HTTP 429).", 429);
				}
				const retryAfter = parseRetryAfterMs(getHeaderCaseInsensitive(response.headers, "retry-after"));
				const delayMs = retryAfter !== null
					? retryAfter
					: Math.round(1000 * Math.pow(2, attempt) + this.random() * 500);
				await this.sleep(delayMs);
				continue;
			}

			if (response.status < 200 || response.status >= 300) {
				throw new TraktApiError(`Trakt API request failed (${response.status}): ${pathAndQuery}`, response.status);
			}

			return response;
		}

		throw new TraktApiError("Trakt API request failed after retries.", 429);
	}

	async getLastActivities(): Promise<TraktLastActivitiesResponse> {
		const response = await this.getWithRetry("/sync/last_activities");
		return parseJsonResponse<TraktLastActivitiesResponse>(response);
	}

	/**
	 * Fetches all watch-history pages since `startAt` (ISO 8601 UTC timestamp).
	 * Explicitly passes `page` and `limit` on every request and stops when either
	 * an empty page is returned or `x-pagination-page-count` is reached.
	 */
	async getHistorySince(startAt: string, limit: number = DEFAULT_HISTORY_PAGE_LIMIT): Promise<TraktHistoryItem[]> {
		const allItems: TraktHistoryItem[] = [];
		let page = 1;

		while (true) {
			const query = new URLSearchParams({
				start_at: startAt,
				page: String(page),
				limit: String(limit),
			}).toString();

			const response = await this.getWithRetry(`/sync/history?${query}`);
			const pageItems = parseJsonResponse<TraktHistoryItem[]>(response);

			if (!Array.isArray(pageItems) || pageItems.length === 0) {
				break;
			}

			allItems.push(...pageItems);

			const pageCountRaw = getHeaderCaseInsensitive(response.headers, "x-pagination-page-count");
			const pageCount = pageCountRaw !== null ? Number.parseInt(pageCountRaw, 10) : Number.NaN;
			if (Number.isFinite(pageCount) && page >= pageCount) {
				break;
			}

			page += 1;
		}

		return allItems;
	}
}
