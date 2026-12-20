/**
 * Resolve Pi host-provided packages for standalone (plain Node) execution.
 *
 * Inside Pi, the extension loader maps host-provided packages to Pi's own
 * bundled copies. Standalone commands such as `node src/cli.ts` do not run
 * through that loader, and Pi's managed git installs intentionally install
 * only production dependencies (host packages stay peer dependencies with no
 * physical copy). Instead of requiring manually created node_modules links
 * (which package manager updates prune), register a Node resolve hook that
 * falls back to the installed Pi host when normal resolution fails.
 */
import {
	existsSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const PI_TUI_PACKAGE = "@earendil-works/pi-tui";
const TYPEBOX_PACKAGE = "typebox";
const SINCLAIR_TYPEBOX_PACKAGE = "@sinclair/typebox";

const HOST_PACKAGES = [
	PI_PACKAGE,
	PI_TUI_PACKAGE,
	TYPEBOX_PACKAGE,
	SINCLAIR_TYPEBOX_PACKAGE,
];

let hooksRegistered = false;
let cachedPiRoot: string | undefined;
let cachedPiRootSearched = false;

function isHostSpecifier(specifier: string): boolean {
	return HOST_PACKAGES.some(
		(pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`),
	);
}

function isMissingPackage(error: unknown, specifier: string): boolean {
	if (!error || typeof error !== "object") return false;
	const { code, message } = error as { code?: unknown; message?: unknown };
	return (
		code === "ERR_MODULE_NOT_FOUND" &&
		typeof message === "string" &&
		message.includes(`'${specifier}'`)
	);
}

function safeRealpath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** Find the enclosing @earendil-works/pi-coding-agent package directory. */
function packageRootFromPath(input: string): string | undefined {
	const real = safeRealpath(input);
	let stats;
	try {
		stats = statSync(real);
	} catch {
		return undefined;
	}
	let dir = stats.isDirectory() ? real : dirname(real);
	for (let depth = 0; depth < 20; depth++) {
		const manifestPath = join(dir, "package.json");
		if (existsSync(manifestPath)) {
			try {
				const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
				if (manifest?.name === PI_PACKAGE) return dir;
			} catch {
				/* ignore malformed manifest and keep walking */
			}
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

/**
 * Package-manager bin shims (npm/pnpm) are scripts that reference the real
 * CLI entry, e.g. "$basedir/../global/.../node_modules/@earendil-works/...".
 * Extract that path so standalone runs work without the physical peer links.
 */
function packageRootFromShim(shim: string): string | undefined {
	const direct = packageRootFromPath(shim);
	if (direct) return direct;

	let text: string;
	try {
		const stats = statSync(shim);
		if (!stats.isFile() || stats.size > 1024 * 1024) return undefined;
		text = readFileSync(shim, "utf8");
	} catch {
		return undefined;
	}
	if (text.includes("\0")) return undefined;

	const shimDir = dirname(shim);
	const expanded = text
		.replaceAll("${basedir}", shimDir)
		.replaceAll("$basedir", shimDir)
		.replaceAll("%~dp0", shimDir + sep)
		.replaceAll("%dp0%", shimDir);

	const pattern = /[^\s"'`<>|;]*@earendil-works[\\/]pi-coding-agent[^\s"'`<>|;]*/g;
	for (const match of expanded.match(pattern) ?? []) {
		const candidate = isAbsolute(match) ? match : resolve(shimDir, match);
		const root = packageRootFromPath(candidate);
		if (root) return root;
	}
	return undefined;
}

function findPiPackageRoot(): string | undefined {
	if (cachedPiRootSearched) return cachedPiRoot;
	cachedPiRootSearched = true;

	const override = process.env.PI_WORKFLOWS_PI_PACKAGE;
	if (override) {
		cachedPiRoot =
			packageRootFromPath(override) ??
			packageRootFromPath(join(override, "package.json"));
		if (cachedPiRoot) return cachedPiRoot;
	}

	const names =
		process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
	const pathDirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
	for (const dir of pathDirs) {
		for (const name of names) {
			const candidate = join(dir, name);
			if (!existsSync(candidate)) continue;
			const root = packageRootFromShim(candidate);
			if (root) {
				cachedPiRoot = root;
				return root;
			}
		}
	}
	return undefined;
}

function pickExportEntry(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (value && typeof value === "object") {
		const obj = value as Record<string, unknown>;
		for (const key of ["import", "node", "default", "require"]) {
			const entry = pickExportEntry(obj[key]);
			if (entry) return entry;
		}
	}
	return undefined;
}

function resolvePiSdkEntry(root: string): string {
	const manifest = JSON.parse(
		readFileSync(join(root, "package.json"), "utf8"),
	);
	let entry: string | undefined;
	if (manifest.exports) {
		const rootExport =
			typeof manifest.exports === "object" &&
			manifest.exports !== null &&
			"." in manifest.exports
				? manifest.exports["."]
				: manifest.exports;
		entry = pickExportEntry(rootExport);
	}
	if (!entry && typeof manifest.main === "string") entry = manifest.main;
	return resolve(root, entry ?? "./dist/index.js");
}

function resolveHostModuleUrl(specifier: string): string | undefined {
	const root = findPiPackageRoot();
	if (!root) return undefined;
	if (specifier === PI_PACKAGE) {
		return pathToFileURL(resolvePiSdkEntry(root)).href;
	}
	try {
		const requireFromPi = createRequire(join(root, "package.json"));
		return pathToFileURL(requireFromPi.resolve(specifier)).href;
	} catch {
		return undefined;
	}
}

/**
 * Install the resolve hook once per process. Normal module resolution always
 * wins (so development checkouts and tests keep using local devDependencies);
 * the Pi host is consulted only when a host-provided package is missing.
 */
export function ensureHostModuleHooks(): void {
	if (hooksRegistered) return;
	if (typeof registerHooks !== "function") return;
	hooksRegistered = true;

	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (!isHostSpecifier(specifier)) {
				return nextResolve(specifier, context);
			}
			try {
				return nextResolve(specifier, context);
			} catch (error) {
				if (!isMissingPackage(error, specifier)) throw error;
				const url = resolveHostModuleUrl(specifier);
				if (!url) {
					throw new Error(
						`Cannot resolve host-provided package "${specifier}" and could not locate the installed Pi host. ` +
							`Run where the "pi" executable is on PATH, or set PI_WORKFLOWS_PI_PACKAGE to the ` +
							`${PI_PACKAGE} package directory.`,
						{ cause: error },
					);
				}
				return { url, shortCircuit: true };
			}
		},
	});
}
