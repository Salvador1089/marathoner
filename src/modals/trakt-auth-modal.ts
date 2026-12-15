import { App, ButtonComponent, Modal, Notice, Setting } from "obsidian";
import type MarathonerPlugin from "../main";
import type { TraktDeviceCodeResponse } from "../trakt/types";

/**
 * Guides the user through Trakt's OAuth Device Code flow (desktop + mobile
 * friendly, no localhost callback server) and prompts for the initial history
 * cursor mode once connected.
 */
export class TraktAuthModal extends Modal {
	private pollTimer: number | null = null;
	private countdownTimer: number | null = null;
	private cancelled = false;
	private pollIntervalMs = 5000;
	private expiresAtMs = 0;

	constructor(
		app: App,
		private readonly plugin: MarathonerPlugin,
		private readonly onComplete?: () => void
	) {
		super(app);
	}

	onOpen(): void {
		this.cancelled = false;
		void this.startDeviceAuth();
	}

	onClose(): void {
		this.cancelled = true;
		this.clearTimers();
		this.contentEl.empty();
	}

	private clearTimers(): void {
		if (this.pollTimer !== null) {
			window.clearTimeout(this.pollTimer);
			this.pollTimer = null;
		}
		if (this.countdownTimer !== null) {
			window.clearInterval(this.countdownTimer);
			this.countdownTimer = null;
		}
	}

	private async startDeviceAuth(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h2", { text: "Connect Trakt" });
		contentEl.createEl("p", { text: "Requesting device authorization code from Trakt..." });

		let deviceCode: TraktDeviceCodeResponse;
		try {
			deviceCode = await this.plugin.traktAuth.requestDeviceCode();
		} catch (err) {
			if (this.cancelled) return;
			contentEl.empty();
			contentEl.createEl("h2", { text: "Connect Trakt" });
			contentEl.createEl("p", {
				text: (err as Error).message,
				cls: "mod-warning",
			});
			new ButtonComponent(contentEl).setButtonText("Close").onClick(() => this.close());
			return;
		}

		if (this.cancelled) return;

		this.pollIntervalMs = Math.max(1000, (deviceCode.interval || 5) * 1000);
		this.expiresAtMs = Date.now() + deviceCode.expires_in * 1000;

		this.renderDeviceCodeStep(deviceCode);
		this.startCountdown();
		this.scheduleNextPoll(deviceCode.device_code);
	}

	private renderDeviceCodeStep(deviceCode: TraktDeviceCodeResponse): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h2", { text: "Connect Trakt" });

		const instructions = contentEl.createEl("p");
		instructions.appendText("1. Open ");
		instructions.createEl("a", {
			text: deviceCode.verification_url,
			href: deviceCode.verification_url,
			attr: { target: "_blank", rel: "noopener noreferrer" },
		});
		instructions.appendText(" in your browser and enter this code:");

		const codeRow = contentEl.createDiv({ cls: "marathoner-trakt-code-row" });
		codeRow.style.display = "flex";
		codeRow.style.alignItems = "center";
		codeRow.style.gap = "12px";
		codeRow.style.margin = "12px 0";

		const codeEl = codeRow.createEl("code", { text: deviceCode.user_code });
		codeEl.style.fontSize = "1.6em";
		codeEl.style.fontWeight = "700";
		codeEl.style.letterSpacing = "0.12em";
		codeEl.style.padding = "6px 12px";

		new ButtonComponent(codeRow).setButtonText("Copy code").onClick(async () => {
			try {
				await navigator.clipboard.writeText(deviceCode.user_code);
				new Notice("Trakt code copied to clipboard.");
			} catch {
				new Notice("Could not copy automatically. Please copy the code manually.");
			}
		});

		const statusEl = contentEl.createEl("p", {
			text: "Waiting for authorization on Trakt...",
			cls: "setting-item-description",
		});
		statusEl.dataset.traktRole = "status";

		const countdownEl = contentEl.createEl("p", {
			text: this.formatRemaining(),
			cls: "setting-item-description",
		});
		countdownEl.dataset.traktRole = "countdown";

		const actions = contentEl.createDiv();
		actions.style.marginTop = "16px";
		new ButtonComponent(actions).setButtonText("Cancel").onClick(() => this.close());
	}

	private formatRemaining(): string {
		const remainingSec = Math.max(0, Math.ceil((this.expiresAtMs - Date.now()) / 1000));
		const mins = Math.floor(remainingSec / 60);
		const secs = remainingSec % 60;
		return `Code expires in ${mins}:${secs.toString().padStart(2, "0")}`;
	}

	private startCountdown(): void {
		this.countdownTimer = window.setInterval(() => {
			if (this.cancelled) return;
			const countdownEl = this.contentEl.querySelector<HTMLElement>("[data-trakt-role='countdown']");
			if (countdownEl) {
				countdownEl.setText(this.formatRemaining());
			}
			if (Date.now() >= this.expiresAtMs) {
				this.clearTimers();
				this.showAbortState("The authorization code expired. Please try again.");
			}
		}, 1000);
	}

	private scheduleNextPoll(deviceCode: string): void {
		if (this.cancelled) return;
		this.pollTimer = window.setTimeout(() => {
			void this.pollOnce(deviceCode);
		}, this.pollIntervalMs);
	}

	private async pollOnce(deviceCode: string): Promise<void> {
		if (this.cancelled) return;
		if (Date.now() >= this.expiresAtMs) {
			this.clearTimers();
			this.showAbortState("The authorization code expired. Please try again.");
			return;
		}

		try {
			const result = await this.plugin.traktAuth.pollDeviceToken(deviceCode);
			if (this.cancelled) return;

			if (result.status === "authorized") {
				this.clearTimers();
				this.renderInitialCursorStep();
				return;
			}
			if (result.status === "pending") {
				this.scheduleNextPoll(deviceCode);
				return;
			}
			if (result.status === "slow_down") {
				this.pollIntervalMs = Math.min(this.pollIntervalMs * 2, 60_000);
				this.scheduleNextPoll(deviceCode);
				return;
			}

			this.clearTimers();
			this.showAbortState(result.reason);
		} catch (err) {
			if (this.cancelled) return;
			this.clearTimers();
			this.showAbortState(`Authorization failed: ${(err as Error).message}`);
		}
	}

	private showAbortState(reason: string): void {
		const statusEl = this.contentEl.querySelector<HTMLElement>("[data-trakt-role='status']");
		if (statusEl) {
			statusEl.setText(reason);
			statusEl.addClass("mod-warning");
		}
	}

	private renderInitialCursorStep(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h2", { text: "Trakt connected" });
		contentEl.createEl("p", {
			text: "Choose how Marathoner should initialize your watch-history sync cursor:",
		});

		let mode: "forward" | "backfill" = "forward";
		let backfillDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

		const dateSettingContainer = contentEl.createDiv();

		new Setting(contentEl)
			.setName("Initial sync mode")
			.setDesc("Forward-only is recommended if you already used Marathoner's one-time Trakt importer.")
			.addDropdown((dropdown) =>
				dropdown
					.addOptions({
						forward: "Forward-only (new watches from now)",
						backfill: "Backfill from a start date",
					})
					.setValue(mode)
					.onChange((value) => {
						mode = value as "forward" | "backfill";
						dateSettingContainer.toggle(mode === "backfill");
					})
			);

		// Place date picker below the dropdown.
		contentEl.appendChild(dateSettingContainer);
		dateSettingContainer.toggle(false);

		const dateSetting = new Setting(dateSettingContainer)
			.setName("Backfill start date")
			.setDesc("Sync watch history starting from this date (YYYY-MM-DD).");
		const dateInput = dateSetting.controlEl.createEl("input", {
			type: "date",
			value: backfillDate,
		}) as HTMLInputElement;
		dateInput.addEventListener("change", () => {
			backfillDate = dateInput.value;
		});

		const footer = contentEl.createDiv();
		footer.style.display = "flex";
		footer.style.justifyContent = "flex-end";
		footer.style.gap = "8px";
		footer.style.marginTop = "16px";

		const finishBtn = new ButtonComponent(footer)
			.setButtonText("Save & finish")
			.setCta()
			.onClick(async () => {
				finishBtn.setDisabled(true);
				if (mode === "forward") {
					this.plugin.settings.trakt.state.historyCursor = new Date().toISOString();
					this.plugin.settings.trakt.state.lastError = null;
					await this.plugin.saveSettings();
					new Notice("Trakt connected (forward-only sync initialized).");
					this.onComplete?.();
					this.close();
					return;
				}

				if (!/^\d{4}-\d{2}-\d{2}$/.test(backfillDate)) {
					new Notice("Please choose a valid YYYY-MM-DD start date.");
					finishBtn.setDisabled(false);
					return;
				}

				const startIso = `${backfillDate}T00:00:00.000Z`;
				this.plugin.settings.trakt.state.historyCursor = startIso;
				this.plugin.settings.trakt.state.lastError = null;
				await this.plugin.saveSettings();

				const notice = new Notice(`Backfilling Trakt history since ${backfillDate}...`, 0);
				const result = await this.plugin.traktPoller.syncNow({
					force: true,
					backfillStartAt: startIso,
				});
				notice.hide();

				if (result.status === "error") {
					new Notice(`Trakt backfill failed: ${result.error ?? "Unknown error"}`);
				} else {
					new Notice(`Trakt backfill complete: ${result.processed} event(s) synced, ${result.skipped} skipped.`);
				}
				this.onComplete?.();
				this.close();
			});
	}
}
