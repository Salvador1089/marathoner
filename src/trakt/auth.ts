import { requestUrl } from "obsidian";
import type {
	TraktDeviceCodeResponse,
	TraktHttpClient,
	TraktHttpResponse,
	TraktOAuthErrorResponse,
	TraktSettings,
	TraktTokenResponse,
	TraktTokens,
} from "./types";

export const TRAKT_AUTH_HOST = "https://auth.trakt.tv";
export const TOKEN_REFRESH_BUFFER_MS = 300_000; // 5 minutes

export class TraktAuthError extends Error {
	constructor(
		message: string,
		public readonly status: number,
		public readonly oauthError?: string
	) {
		super(message);
		this.name = "TraktAuthError";
	}
}

export type DeviceTokenPollResult =
	| { status: "authorized"; tokens: TraktTokens }
	| { status: "pending" }
	| { status: "slow_down" }
	| { status: "aborted"; code: number; reason: string };

export interface TraktAuthAdapter {
	getSettings: () => TraktSettings;
	saveSettings: () => Promise<void>;
	notify?: (message: string) => void;
	request?: TraktHttpClient;
	now?: () => number;
}

function defaultRequest(req: Parameters<TraktHttpClient>[0]): Promise<TraktHttpResponse> {
	return requestUrl(req) as Promise<TraktHttpResponse>;
}

function parseJsonBody<T>(response: TraktHttpResponse): T | null {
	if (response.json && typeof response.json === "object") {
		return response.json as T;
	}
	if (!response.text) return null;
	try {
		return JSON.parse(response.text) as T;
	} catch {
		return null;
	}
}

function formatOAuthError(response: TraktHttpResponse): { error?: string; message: string } {
	const body = parseJsonBody<TraktOAuthErrorResponse>(response);
	const error = body?.error;
	const description = body?.error_description;
	if (error && description) {
		return { error, message: `${error}: ${description}` };
	}
	if (description) {
		return { error, message: description };
	}
	if (error) {
		return { error, message: error };
	}
	return { message: `HTTP ${response.status}` };
}

export function tokensFromResponse(data: TraktTokenResponse, nowMs: number = Date.now()): TraktTokens {
	const createdAtSec = typeof data.created_at === "number" && data.created_at > 0
		? data.created_at
		: Math.floor(nowMs / 1000);
	const expiresInSec = typeof data.expires_in === "number" ? data.expires_in : 0;

	return {
		accessToken: data.access_token,
		refreshToken: data.refresh_token,
		expiresAt: (createdAtSec + expiresInSec) * 1000,
	};
}

/**
 * Handles Trakt OAuth Device Code flow, proactive token refresh with a
 * single-flight mutex (preventing concurrent refresh_token rotation races),
 * and token revocation.
 */
export class TraktAuthManager {
	private refreshPromise: Promise<string> | null = null;
	private readonly request: TraktHttpClient;
	private readonly now: () => number;

	constructor(private readonly adapter: TraktAuthAdapter) {
		this.request = adapter.request ?? defaultRequest;
		this.now = adapter.now ?? (() => Date.now());
	}

	async requestDeviceCode(): Promise<TraktDeviceCodeResponse> {
		const clientId = this.adapter.getSettings().clientId.trim();
		if (!clientId) {
			throw new TraktAuthError("Trakt Client ID is not configured.", 0);
		}

		const response = await this.request({
			url: `${TRAKT_AUTH_HOST}/oauth/device/code`,
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ client_id: clientId }),
			throw: false,
		});

		if (response.status !== 200) {
			const err = formatOAuthError(response);
			throw new TraktAuthError(`Failed to start Trakt device auth (${err.message}).`, response.status, err.error);
		}

		const body = parseJsonBody<TraktDeviceCodeResponse>(response);
		if (!body?.device_code || !body.user_code || !body.verification_url) {
			throw new TraktAuthError("Trakt returned an incomplete device code response.", response.status);
		}

		return body;
	}

	async pollDeviceToken(deviceCode: string): Promise<DeviceTokenPollResult> {
		const settings = this.adapter.getSettings();
		const payload: Record<string, string> = {
			code: deviceCode,
			client_id: settings.clientId.trim(),
		};
		const clientSecret = settings.clientSecret.trim();
		if (clientSecret) {
			payload.client_secret = clientSecret;
		}

		const response = await this.request({
			url: `${TRAKT_AUTH_HOST}/oauth/device/token`,
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			throw: false,
		});

		if (response.status === 200) {
			const body = parseJsonBody<TraktTokenResponse>(response);
			if (!body?.access_token || !body.refresh_token) {
				return { status: "aborted", code: 200, reason: "Trakt returned an incomplete token response." };
			}
			const tokens = tokensFromResponse(body, this.now());
			settings.tokens = tokens;
			settings.state.lastError = null;
			await this.adapter.saveSettings();
			return { status: "authorized", tokens };
		}

		if (response.status === 400) {
			return { status: "pending" };
		}

		if (response.status === 429) {
			return { status: "slow_down" };
		}

		if (response.status === 404) {
			return { status: "aborted", code: 404, reason: "Invalid device code." };
		}
		if (response.status === 409) {
			return { status: "aborted", code: 409, reason: "This code was already used." };
		}
		if (response.status === 410) {
			return { status: "aborted", code: 410, reason: "The authorization code expired. Please try again." };
		}
		if (response.status === 418) {
			return { status: "aborted", code: 418, reason: "Authorization was denied on Trakt." };
		}

		const err = formatOAuthError(response);
		return { status: "aborted", code: response.status, reason: `Unexpected Trakt auth error (${err.message}).` };
	}

	async getValidAccessToken(): Promise<string> {
		const settings = this.adapter.getSettings();
		const tokens = settings.tokens;
		if (!tokens?.accessToken) {
			throw new TraktAuthError("Trakt is not connected.", 401);
		}

		if (this.now() < tokens.expiresAt - TOKEN_REFRESH_BUFFER_MS) {
			return tokens.accessToken;
		}

		return this.refreshAccessToken();
	}

	/**
	 * Refreshes the Trakt access token using a single-flight in-memory mutex so
	 * concurrent callers never race and invalidate a rotated refresh_token.
	 */
	async refreshAccessToken(): Promise<string> {
		if (this.refreshPromise) {
			return this.refreshPromise;
		}

		this.refreshPromise = this.performRefresh();
		try {
			return await this.refreshPromise;
		} finally {
			this.refreshPromise = null;
		}
	}

	private async performRefresh(): Promise<string> {
		const settings = this.adapter.getSettings();
		const tokens = settings.tokens;
		if (!tokens?.refreshToken) {
			throw new TraktAuthError("No Trakt refresh token available. Please reconnect.", 401);
		}

		const payload: Record<string, string> = {
			refresh_token: tokens.refreshToken,
			client_id: settings.clientId.trim(),
			redirect_uri: "urn:ietf:wg:oauth:2.0:oob",
			grant_type: "refresh_token",
		};
		const clientSecret = settings.clientSecret.trim();
		if (clientSecret) {
			payload.client_secret = clientSecret;
		}

		const response = await this.request({
			url: `${TRAKT_AUTH_HOST}/oauth/token`,
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			throw: false,
		});

		if (response.status === 200) {
			const body = parseJsonBody<TraktTokenResponse>(response);
			if (!body?.access_token || !body.refresh_token) {
				throw new TraktAuthError("Trakt returned an incomplete refresh response.", response.status);
			}
			const rotated = tokensFromResponse(body, this.now());
			settings.tokens = rotated;
			settings.state.lastError = null;
			// Persist rotated tokens immediately before resolving so a subsequent
			// crash or reload never leaves an invalidated refresh_token on disk.
			await this.adapter.saveSettings();
			return rotated.accessToken;
		}

		const err = formatOAuthError(response);
		if (response.status === 400 && err.error === "invalid_grant") {
			const msg = "Trakt session expired or was revoked (invalid_grant). Please reconnect in Settings > Marathoner.";
			settings.tokens = null;
			settings.state.lastError = msg;
			await this.adapter.saveSettings();
			this.adapter.notify?.(msg);
			throw new TraktAuthError(msg, 400, "invalid_grant");
		}

		throw new TraktAuthError(`Trakt token refresh failed (${err.message}).`, response.status, err.error);
	}

	async revokeTokens(): Promise<void> {
		const settings = this.adapter.getSettings();
		const accessToken = settings.tokens?.accessToken;
		const clientId = settings.clientId.trim();

		if (accessToken && clientId) {
			const payload: Record<string, string> = {
				token: accessToken,
				client_id: clientId,
			};
			const clientSecret = settings.clientSecret.trim();
			if (clientSecret) {
				payload.client_secret = clientSecret;
			}

			try {
				await this.request({
					url: `${TRAKT_AUTH_HOST}/oauth/revoke`,
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(payload),
					throw: false,
				});
			} catch {
				// Best-effort revocation; always clear local tokens below.
			}
		}

		settings.tokens = null;
		settings.state.lastError = null;
		await this.adapter.saveSettings();
	}
}
