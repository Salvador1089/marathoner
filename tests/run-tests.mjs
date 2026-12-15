import esbuild from "esbuild";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outfile = join(tmpdir(), `marathoner-trakt-tests-${Date.now()}.cjs`);

const obsidianStubPlugin = {
	name: "obsidian-stub",
	setup(build) {
		build.onResolve({ filter: /^obsidian$/ }, () => ({
			path: "obsidian",
			namespace: "obsidian-stub",
		}));
		build.onLoad({ filter: /.*/, namespace: "obsidian-stub" }, () => ({
			contents: `
				export function requestUrl() {
					throw new Error("Unexpected real requestUrl call in unit tests");
				}
				export function normalizePath(p) { return p; }
				export class Notice { constructor(msg) { this.msg = msg; } hide() {} }
				export class Modal {}
				export class SuggestModal {}
				export class AbstractInputSuggest {}
				export class ItemView {}
				export class Plugin {}
				export class PluginSettingTab {}
				export class Setting {}
				export class ButtonComponent {}
				export class DropdownComponent {}
				export class ToggleComponent {}
				export class TFile {}
				export class TFolder {}
				export const Platform = { isMobile: false };
				export function debounce(fn) { return fn; }
				export function setIcon() {}
			`,
			loader: "js",
		}));
	},
};

try {
	await esbuild.build({
		entryPoints: ["tests/trakt.test.ts"],
		bundle: true,
		platform: "node",
		format: "cjs",
		target: "node20",
		outfile,
		plugins: [obsidianStubPlugin],
	});

	const result = spawnSync(process.execPath, ["--test", outfile], { stdio: "inherit" });
	process.exitCode = result.status ?? 1;
} finally {
	try {
		rmSync(outfile, { force: true });
	} catch {
		// ignore cleanup errors
	}
}
