/*
 * TFS benchmark suite.
 *
 * Compares:
 *   - Native OPFS (raw FileSystemDirectoryHandle / FileSystemFileHandle)
 *   - TFS current (dist/web/tfs.js)
 *   - TFS original (bench/vendor/tfs-old.js, built from git commit a0489bf)
 *   - LightningFS 4.10.5 (bench/vendor/lightning-fs.min.js, IndexedDB-backed)
 *
 * Query parameters:
 *   ?n=200        base number of measured iterations per scenario (default 200)
 *   ?warmup=20    base number of warmup iterations per scenario (default 20)
 *   ?only=id,id   run only the listed scenario ids (optional, useful while debugging)
 */

const params = new URLSearchParams(location.search);
const ITERATIONS = Math.max(1, Number(params.get("n")) || 200);
const WARMUP = Math.max(0, Number(params.get("warmup") ?? 20));
const ONLY = (params.get("only") || "")
	.split(",")
	.map(value => value.trim())
	.filter(Boolean);

const BENCH_ROOT = "tfs-bench";
const LIGHTNING_DB = "tfs-bench-lightning";
const TFS_OLD_COMMIT = "a0489bf";
const LIGHTNING_VERSION = "4.10.5";

const $ = id => document.getElementById(id);
const setStatus = text => {
	$("status").textContent = text;
};
const setProgress = fraction => {
	$("progressBar").style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
};

const makePayload = size => {
	const payload = new Uint8Array(size);
	for (let offset = 0; offset < size; offset += 65536) {
		const chunk = crypto.getRandomValues(new Uint8Array(Math.min(65536, size - offset)));
		payload.set(chunk, offset);
	}
	return payload;
};

const PAYLOADS = {
	"256b": makePayload(256),
	"1kb": makePayload(1024),
	"64kb": makePayload(64 * 1024),
	"1mb": makePayload(1024 * 1024),
};

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

const formatError = error => {
	if (!error) return "unknown error";
	const name = error.name && error.name !== "Error" ? `${error.name}: ` : "";
	return `${name}${error.message ?? String(error)}`;
};

const summarize = samples => {
	const sorted = [...samples].sort((a, b) => a - b);
	const count = sorted.length;
	const quantile = q => {
		if (count === 0) return Number.NaN;
		const position = (count - 1) * q;
		const lower = Math.floor(position);
		const upper = Math.ceil(position);
		if (lower === upper) return sorted[lower];
		return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
	};
	const mean = count === 0 ? Number.NaN : sorted.reduce((total, value) => total + value, 0) / count;
	const variance = count > 1 ? sorted.reduce((total, value) => total + (value - mean) ** 2, 0) / (count - 1) : 0;
	const median = quantile(0.5);
	return {
		count,
		median,
		p95: quantile(0.95),
		p99: quantile(0.99),
		mean,
		min: count ? sorted[0] : Number.NaN,
		max: count ? sorted[count - 1] : Number.NaN,
		stddev: Math.sqrt(variance),
		opsPerSec: median > 0 ? 1000 / median : Number.NaN,
	};
};

// ---------------------------------------------------------------------------
// Native OPFS adapter
// ---------------------------------------------------------------------------

const walk = async (root, parts, create = false) => {
	let dir = root;
	for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
	return dir;
};

const splitPath = rel => {
	const parts = String(rel).split("/").filter(Boolean);
	return { dirs: parts.slice(0, -1), name: parts[parts.length - 1] };
};

const createNativeOps = root => {
	const writeFileAt = async (rel, data) => {
		const { dirs, name } = splitPath(rel);
		const dir = await walk(root, dirs, true);
		const handle = await dir.getFileHandle(name, { create: true });
		const writable = await handle.createWritable();
		await writable.write(data);
		await writable.close();
	};

	return {
		writeNew: writeFileAt,
		overwrite: writeFileAt,
		append: async (rel, data) => {
			const { dirs, name } = splitPath(rel);
			const handle = await (await walk(root, dirs)).getFileHandle(name);
			const file = await handle.getFile();
			const writable = await handle.createWritable({ keepExistingData: true });
			await writable.seek(file.size);
			await writable.write(data);
			await writable.close();
		},
		read: async rel => {
			const { dirs, name } = splitPath(rel);
			const handle = await (await walk(root, dirs)).getFileHandle(name);
			await (await handle.getFile()).arrayBuffer();
		},
		stat: async rel => {
			const { dirs, name } = splitPath(rel);
			const handle = await (await walk(root, dirs)).getFileHandle(name);
			await handle.getFile();
		},
		statDir: async rel => {
			const { dirs, name } = splitPath(rel);
			await walk(root, dirs.concat(name));
		},
		readdir: async rel => {
			const { dirs, name } = splitPath(rel);
			const dir = await walk(root, dirs.concat(name));
			const names = [];
			for await (const [name] of dir.entries()) names.push(name);
			return names;
		},
		unlink: async rel => {
			const { dirs, name } = splitPath(rel);
			await (await walk(root, dirs)).removeEntry(name);
		},
		mkdir: async rel => {
			const { dirs, name } = splitPath(rel);
			await walk(root, dirs.concat(name), true);
		},
		rmdir: async rel => {
			const { dirs, name } = splitPath(rel);
			await (await walk(root, dirs)).removeEntry(name);
		},
	};
};

// ---------------------------------------------------------------------------
// TFS adapter (used by both current and original builds)
// ---------------------------------------------------------------------------

const createTfsOps = fs => ({
	writeNew: (rel, data) => fs.writeFile(`/${rel}`, data),
	overwrite: (rel, data) => fs.writeFile(`/${rel}`, data),
	append: (rel, data) => fs.appendFile(`/${rel}`, data),
	read: rel => fs.readFile(`/${rel}`, { encoding: null }),
	stat: rel => fs.stat(`/${rel}`),
	statDir: rel => fs.stat(`/${rel}`),
	readdir: rel => fs.readdir(`/${rel}`),
	unlink: rel => fs.unlink(`/${rel}`),
	mkdir: rel => fs.mkdir(`/${rel}`),
	rmdir: rel => fs.rmdir(`/${rel}`),
});

// ---------------------------------------------------------------------------
// LightningFS adapter
// ---------------------------------------------------------------------------

const createLightningOps = pfs => {
	const mkdirRecursive = async rel => {
		let current = "";
		for (const part of String(rel).split("/").filter(Boolean)) {
			current += `/${part}`;
			try {
				await pfs.mkdir(current);
			} catch (error) {
				const code = error?.code || error?.name;
				if (code !== "EEXIST") throw error;
			}
		}
	};

	return {
		writeNew: (rel, data) => pfs.writeFile(`/${rel}`, data),
		overwrite: (rel, data) => pfs.writeFile(`/${rel}`, data),
		// LightningFS has no appendFile: emulate the only option available (read + rewrite).
		append: async (rel, data) => {
			const existing = await pfs.readFile(`/${rel}`);
			const combined = new Uint8Array(existing.length + data.length);
			combined.set(existing, 0);
			combined.set(data, existing.length);
			await pfs.writeFile(`/${rel}`, combined);
		},
		read: rel => pfs.readFile(`/${rel}`),
		stat: rel => pfs.stat(`/${rel}`),
		statDir: rel => pfs.stat(`/${rel}`),
		readdir: rel => pfs.readdir(`/${rel}`),
		unlink: rel => pfs.unlink(`/${rel}`),
		mkdir: mkdirRecursive,
		rmdir: rel => pfs.rmdir(`/${rel}`),
	};
};

// ---------------------------------------------------------------------------
// Composite operations (shared by all adapters so the work is identical)
// ---------------------------------------------------------------------------

const withCompositeOps = (id, label, ops) => {
	const full = {
		...ops,
		writeRead: async (rel, data) => {
			await ops.writeNew(rel, data);
			await ops.read(rel);
		},
		writeBatch: async (rel, data, count) => {
			await Promise.all(Array.from({ length: count }, (_, index) => ops.writeNew(`${rel}-${index}.bin`, data)));
		},
		unlinkBatch: async (rel, _data, count) => {
			await Promise.all(Array.from({ length: count }, (_, index) => ops.unlink(`${rel}-${index}.bin`)));
		},
		listStat: async rel => {
			const entries = await ops.readdir(rel);
			await Promise.all(entries.map(entry => ops.stat(`${rel}/${entry}`)));
		},
		mixed: async (rel, data) => {
			await ops.mkdir(rel);
			await ops.mkdir(`${rel}/sub`);
			await Promise.all(Array.from({ length: 5 }, (_, index) => ops.writeNew(`${rel}/sub/f-${index}.bin`, data)));
			await Promise.all(Array.from({ length: 5 }, (_, index) => ops.read(`${rel}/sub/f-${index}.bin`)));
			await ops.stat(`${rel}/sub/f-0.bin`);
			await ops.readdir(`${rel}/sub`);
			await Promise.all(Array.from({ length: 5 }, (_, index) => ops.unlink(`${rel}/sub/f-${index}.bin`)));
			await ops.rmdir(`${rel}/sub`);
			await ops.rmdir(rel);
		},
	};
	return { id, label, ops: full };
};

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

const SCENARIOS = [
	{
		id: "write-256b",
		category: "Writes",
		name: "write new 256 B file (flat)",
		op: "writeNew",
		data: "256b",
		path: i => `flat-small/new-${i}.bin`,
		dirs: ["flat-small"],
	},
	{
		id: "write-1kb",
		category: "Writes",
		name: "write new 1 KB file (flat)",
		op: "writeNew",
		data: "1kb",
		path: i => `flat/new-${i}.bin`,
		dirs: ["flat"],
	},
	{
		id: "write-1kb-depth3",
		category: "Writes",
		name: "write new 1 KB file (depth 3)",
		op: "writeNew",
		data: "1kb",
		path: i => `deep/a/b/c/new-${i}.bin`,
		dirs: ["deep/a/b/c"],
	},
	{
		id: "write-64kb",
		category: "Writes",
		name: "write new 64 KB file",
		op: "writeNew",
		data: "64kb",
		path: i => `med/new-${i}.bin`,
		dirs: ["med"],
		iterations: n => Math.min(n, 80),
	},
	{
		id: "write-1mb",
		category: "Writes",
		name: "write new 1 MB file",
		op: "writeNew",
		data: "1mb",
		path: i => `large/new-${i}.bin`,
		dirs: ["large"],
		iterations: n => Math.min(n, 25),
	},
	{
		id: "overwrite-1kb",
		category: "Writes",
		name: "overwrite existing 1 KB file",
		op: "overwrite",
		data: "1kb",
		path: () => "over/file.bin",
		dirs: ["over"],
		files: [{ path: "over/file.bin", data: "1kb" }],
	},
	{
		id: "append-1kb",
		category: "Writes",
		name: "append 1 KB to growing file",
		op: "append",
		data: "1kb",
		path: () => "append/file.bin",
		dirs: ["append"],
		files: [{ path: "append/file.bin", data: "1kb" }],
	},
	{
		id: "write-read-1kb",
		category: "Writes",
		name: "write + read 1 KB round trip",
		op: "writeRead",
		data: "1kb",
		path: i => `roundtrip/new-${i}.bin`,
		dirs: ["roundtrip"],
	},
	{
		id: "batch-write-10",
		category: "Stress",
		name: "write 10 x 1 KB concurrently",
		op: "writeBatch",
		count: 10,
		data: "1kb",
		path: i => `batch10/b-${i}`,
		dirs: ["batch10"],
		iterations: n => Math.min(n, 60),
	},
	{
		id: "batch-write-50",
		category: "Stress",
		name: "write 50 x 1 KB concurrently",
		op: "writeBatch",
		count: 50,
		data: "1kb",
		path: i => `batch50/b-${i}`,
		dirs: ["batch50"],
		iterations: n => Math.min(n, 20),
	},
	{
		id: "read-1kb",
		category: "Reads",
		name: "read 1 KB file",
		op: "read",
		data: "1kb",
		path: () => "read/1kb.bin",
		dirs: ["read"],
		files: [{ path: "read/1kb.bin", data: "1kb" }],
	},
	{
		id: "read-64kb",
		category: "Reads",
		name: "read 64 KB file",
		op: "read",
		data: "64kb",
		path: () => "read/64kb.bin",
		dirs: ["read"],
		files: [{ path: "read/64kb.bin", data: "64kb" }],
		iterations: n => Math.min(n, 80),
	},
	{
		id: "read-1mb",
		category: "Reads",
		name: "read 1 MB file",
		op: "read",
		data: "1mb",
		path: () => "read/1mb.bin",
		dirs: ["read"],
		files: [{ path: "read/1mb.bin", data: "1mb" }],
		iterations: n => Math.min(n, 25),
	},
	{
		id: "stat-file",
		category: "Metadata",
		name: "stat file",
		op: "stat",
		path: () => "read/1kb.bin",
		dirs: ["read"],
		files: [{ path: "read/1kb.bin", data: "1kb" }],
	},
	{
		id: "stat-dir",
		category: "Metadata",
		name: "stat directory (depth 3)",
		op: "statDir",
		path: () => "deep/a/b/c",
		dirs: ["deep/a/b/c"],
	},
	{
		id: "readdir-300",
		category: "Metadata",
		name: "readdir (300 entries)",
		op: "readdir",
		path: () => "many-300",
		dirs: ["many-300"],
		seed: { dir: "many-300", count: 300 },
		iterations: n => Math.min(n, 40),
	},
	{
		id: "readdir-1000",
		category: "Stress",
		name: "readdir (1000 entries)",
		op: "readdir",
		path: () => "many-1000",
		dirs: ["many-1000"],
		seed: { dir: "many-1000", count: 1000 },
		iterations: n => Math.min(n, 12),
	},
	{
		id: "list-stat-100",
		category: "Stress",
		name: "readdir + stat 100 files",
		op: "listStat",
		path: () => "list100",
		dirs: ["list100"],
		seed: { dir: "list100", count: 100 },
		iterations: n => Math.min(n, 30),
	},
	{
		id: "unlink-1kb",
		category: "Delete",
		name: "unlink file",
		op: "unlink",
		data: "1kb",
		path: i => `unlink/f-${i}.bin`,
		dirs: ["unlink"],
		precreateFiles: true,
	},
	{
		id: "batch-unlink-20",
		category: "Stress",
		name: "unlink 20 files concurrently",
		op: "unlinkBatch",
		count: 20,
		data: "1kb",
		path: i => `batch-unlink/b-${i}`,
		dirs: ["batch-unlink"],
		precreateBatch: true,
		iterations: n => Math.min(n, 20),
	},
	{
		id: "mkdir",
		category: "Directories",
		name: "mkdir single directory",
		op: "mkdir",
		path: i => `mk/d-${i}`,
		dirs: ["mk"],
	},
	{
		id: "rmdir",
		category: "Directories",
		name: "rmdir empty directory",
		op: "rmdir",
		path: i => `rm/d-${i}`,
		dirs: ["rm"],
		precreateDirs: true,
	},
	{
		id: "mixed-session",
		category: "Mixed",
		name: "mixed session (mkdir, 5 writes, 5 reads, stat, readdir, 5 unlinks, rmdir)",
		op: "mixed",
		data: "1kb",
		path: i => `mixed/s-${i}`,
		dirs: ["mixed"],
		iterations: n => Math.min(n, 40),
	},
];

const scenarioCounts = scenario => {
	const iterations = scenario.iterations ? scenario.iterations(ITERATIONS) : ITERATIONS;
	const warmup = Math.min(WARMUP, Math.max(1, Math.floor(iterations / 4)));
	return { iterations, warmup, total: iterations + warmup };
};

const prepareScenario = async (adapter, scenario, total) => {
	const ops = adapter.ops;
	for (const dir of scenario.dirs ?? []) await ops.mkdir(dir);
	for (const file of scenario.files ?? []) await ops.writeNew(file.path, PAYLOADS[file.data ?? "1kb"]);
	if (scenario.seed) {
		for (let index = 0; index < scenario.seed.count; index++) {
			await ops.writeNew(`${scenario.seed.dir}/seed-${index}.bin`, PAYLOADS["1kb"]);
		}
	}
	if (scenario.precreateFiles) {
		for (let index = 0; index < total; index++) {
			await ops.writeNew(scenario.path(index), PAYLOADS[scenario.data ?? "1kb"]);
		}
	}
	if (scenario.precreateBatch) {
		for (let index = 0; index < total; index++) {
			for (let item = 0; item < scenario.count; item++) {
				await ops.writeNew(`${scenario.path(index)}-${item}.bin`, PAYLOADS[scenario.data ?? "1kb"]);
			}
		}
	}
	if (scenario.precreateDirs) {
		for (let index = 0; index < total; index++) {
			await ops.mkdir(scenario.path(index));
		}
	}
};

const runScenarioOnAdapter = async (adapter, scenario) => {
	const { iterations, warmup, total } = scenarioCounts(scenario);
	await prepareScenario(adapter, scenario, total);
	const op = adapter.ops[scenario.op];
	if (typeof op !== "function") throw new Error(`operation "${scenario.op}" is not supported by ${adapter.label}`);
	const payload = PAYLOADS[scenario.data ?? "1kb"];
	const samples = new Array(iterations);
	for (let index = 0; index < total; index++) {
		const target = scenario.path(index);
		const start = performance.now();
		await op(target, payload, scenario.count);
		const elapsed = performance.now() - start;
		if (index >= warmup) samples[index - warmup] = elapsed;
	}
	return { ...summarize(samples), samples, iterations, warmup };
};

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const IMPL_ORDER = ["native", "tfsCurrent", "tfsOld", "lightning"];
const IMPL_LABELS = {
	native: "Native OPFS",
	tfsCurrent: "TFS current",
	tfsOld: `TFS original (${TFS_OLD_COMMIT})`,
	lightning: `LightningFS ${LIGHTNING_VERSION}`,
};

const ratioClass = ratio => (ratio > 1.05 ? "slower" : ratio < 0.95 ? "faster" : "");

const formatNumber = (value, digits = 3) => (typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "n/a");

const renderMeta = meta => {
	const rows = [
		["Finished", meta.finishedAt],
		["Base iterations", `${ITERATIONS} (measured) + up to ${WARMUP} warmup`],
		["User agent", meta.userAgent],
		["Hardware concurrency", String(meta.hardwareConcurrency ?? "unknown")],
		["OPFS roots", `${BENCH_ROOT}/<scenario>/{native,tfs-current,tfs-old} (fresh root per scenario)`],
		["LightningFS databases", `${LIGHTNING_DB}-<scenario>`],
		["Implementations", IMPL_ORDER.map(id => `${IMPL_LABELS[id]}: ${meta.implementations[id]}`).join(" | ")],
	];
	$("meta").innerHTML = rows.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join("");
};

const renderSummary = results => {
	const header = `<tr>
<th>Operation</th>
<th>Native OPFS</th>
<th>TFS current</th>
<th>TFS original</th>
<th>LightningFS</th>
<th>Current / native</th>
<th>Old / native</th>
<th>Lightning / native</th>
<th>Current / old</th>
</tr>`;
	const rows = results
		.map(result => {
			const successful = IMPL_ORDER.filter(id => result.impls[id] && !result.impls[id].error);
			const bestMedian = successful.length ? Math.min(...successful.map(id => result.impls[id].median)) : Number.NaN;
			const native = result.impls.native && !result.impls.native.error ? result.impls.native.median : Number.NaN;
			const current = result.impls.tfsCurrent && !result.impls.tfsCurrent.error ? result.impls.tfsCurrent.median : Number.NaN;
			const old = result.impls.tfsOld && !result.impls.tfsOld.error ? result.impls.tfsOld.median : Number.NaN;
			const lightning = result.impls.lightning && !result.impls.lightning.error ? result.impls.lightning.median : Number.NaN;
			const ratioCell = (numerator, denominator) => {
				if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
					return "<td>n/a</td>";
				}
				const ratio = numerator / denominator;
				return `<td class="${ratioClass(ratio)}">${ratio.toFixed(2)}x</td>`;
			};
			const coloredCells = IMPL_ORDER.map(id => {
				const entry = result.impls[id];
				if (!entry || entry.error) return `<td class="error" title="${escapeHtml(entry?.error ?? "not run")}">error</td>`;
				const isBest = entry.median === bestMedian;
				return `<td class="${isBest ? "best" : ""}">${formatNumber(entry.median)}</td>`;
			}).join("");
			return `<tr>
<td>${escapeHtml(result.name)}</td>
${coloredCells}
${ratioCell(current, native)}
${ratioCell(old, native)}
${ratioCell(lightning, native)}
${ratioCell(current, old)}
</tr>`;
		})
		.join("");
	$("results").innerHTML = `<table><thead>${header}</thead><tbody>${rows}</tbody></table>`;
};

const renderDetails = results => {
	const header = `<tr>
<th>Operation</th>
<th>Implementation</th>
<th>Measured</th>
<th>Warmup</th>
<th>Median ms</th>
<th>p95 ms</th>
<th>p99 ms</th>
<th>Mean ms</th>
<th>Min ms</th>
<th>Max ms</th>
<th>Std dev ms</th>
<th>Ops/s</th>
<th>vs native</th>
</tr>`;
	const rows = [];
	for (const result of results) {
		const native = result.impls.native && !result.impls.native.error ? result.impls.native.median : Number.NaN;
		for (const id of IMPL_ORDER) {
			const entry = result.impls[id];
			const nameCell = id === IMPL_ORDER[0] ? `<td rowspan="${IMPL_ORDER.length}">${escapeHtml(result.name)}</td>` : "";
			if (!entry || entry.error) {
				rows.push(`<tr>${nameCell}<td>${escapeHtml(IMPL_LABELS[id])}</td><td class="error" colspan="11">${escapeHtml(entry?.error ?? "not run")}</td></tr>`);
				continue;
			}
			const ratio = Number.isFinite(native) && native > 0 ? entry.median / native : Number.NaN;
			const ratioText = Number.isFinite(ratio) ? `${ratio.toFixed(2)}x` : "n/a";
			rows.push(`<tr>
${nameCell}
<td>${escapeHtml(IMPL_LABELS[id])}</td>
<td>${entry.iterations}</td>
<td>${entry.warmup}</td>
<td>${formatNumber(entry.median)}</td>
<td>${formatNumber(entry.p95)}</td>
<td>${formatNumber(entry.p99)}</td>
<td>${formatNumber(entry.mean)}</td>
<td>${formatNumber(entry.min)}</td>
<td>${formatNumber(entry.max)}</td>
<td>${formatNumber(entry.stddev)}</td>
<td>${formatNumber(entry.opsPerSec, 1)}</td>
<td class="${Number.isFinite(ratio) ? ratioClass(ratio) : ""}">${ratioText}</td>
</tr>`);
		}
	}
	$("details").innerHTML = `<table><thead>${header}</thead><tbody>${rows.join("")}</tbody></table>`;
};

const downloadJson = () => {
	const data = { meta: window.benchMeta, scenarios: window.benchResults };
	const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = `tfs-bench-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
	document.body.appendChild(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
};

// ---------------------------------------------------------------------------
// Benchmark driver
// ---------------------------------------------------------------------------

const IMPLEMENTATION_VERSIONS = {
	native: "browser File System Access API (OPFS)",
	tfsCurrent: `@terbiumos/tfs ${window.TFSCurrent?.version ?? "1.1.0"} (dist/web/tfs.js)`,
	tfsOld: `@terbiumos/tfs 1.1.0 (git ${TFS_OLD_COMMIT})`,
	lightning: `@isomorphic-git/lightning-fs ${LIGHTNING_VERSION}`,
};

// Each scenario gets its own OPFS root per implementation and its own LightningFS
// database, so files/metadata left by earlier scenarios cannot skew later timings.
const createScenarioImplementations = async (benchDir, scenarioId) => {
	const scenarioDir = await benchDir.getDirectoryHandle(scenarioId, { create: true });
	const nativeRoot = await scenarioDir.getDirectoryHandle("native", { create: true });
	const currentRoot = await scenarioDir.getDirectoryHandle("tfs-current", { create: true });
	const oldRoot = await scenarioDir.getDirectoryHandle("tfs-old", { create: true });

	const currentTfs = new window.TFSCurrent(currentRoot);
	await currentTfs.ready;
	const oldTfs = new window.TFSOld(oldRoot);
	await oldTfs.ready;

	const lightningFs = new window.LightningFS();
	await lightningFs.promises.init(`${LIGHTNING_DB}-${scenarioId}`, { wipe: true });

	return {
		native: withCompositeOps("native", IMPL_LABELS.native, createNativeOps(nativeRoot)),
		tfsCurrent: withCompositeOps("tfsCurrent", IMPL_LABELS.tfsCurrent, createTfsOps(currentTfs.fs.promises)),
		tfsOld: withCompositeOps("tfsOld", IMPL_LABELS.tfsOld, createTfsOps(oldTfs.fs.promises)),
		lightning: withCompositeOps("lightning", IMPL_LABELS.lightning, createLightningOps(lightningFs.promises)),
	};
};

const run = async () => {
	$("run").disabled = true;
	$("download").disabled = true;
	$("results").innerHTML = "";
	$("details").innerHTML = "";
	setProgress(0);
	const startedAt = new Date().toISOString();
	const results = [];
	window.benchResults = results;
	window.benchMeta = null;
	try {
		setStatus("initializing benchmark storage...");
		const opfs = await navigator.storage.getDirectory();
		await opfs.removeEntry(BENCH_ROOT, { recursive: true }).catch(() => {});
		const benchDir = await opfs.getDirectoryHandle(BENCH_ROOT, { create: true });
		const scenarios = ONLY.length ? SCENARIOS.filter(scenario => ONLY.includes(scenario.id)) : SCENARIOS;
		const meta = {
			startedAt,
			finishedAt: null,
			userAgent: navigator.userAgent,
			hardwareConcurrency: navigator.hardwareConcurrency,
			iterations: ITERATIONS,
			warmup: WARMUP,
			implementations: IMPLEMENTATION_VERSIONS,
			scenarios: scenarios.map(scenario => scenario.id),
		};
		window.benchMeta = meta;
		renderMeta(meta);

		const totalTasks = scenarios.length * IMPL_ORDER.length;
		let completedTasks = 0;
		for (const [scenarioIndex, scenario] of scenarios.entries()) {
			const implOrder = IMPL_ORDER.map((_, offset) => IMPL_ORDER[(offset + scenarioIndex) % IMPL_ORDER.length]);
			const result = { id: scenario.id, name: scenario.name, category: scenario.category, impls: {} };
			results.push(result);
			const implementations = await createScenarioImplementations(benchDir, scenario.id);
			for (const implId of implOrder) {
				const adapter = implementations[implId];
				setStatus(`${scenarioIndex + 1}/${scenarios.length} ${scenario.name} — ${adapter.label}`);
				try {
					result.impls[implId] = await runScenarioOnAdapter(adapter, scenario);
				} catch (error) {
					result.impls[implId] = { error: formatError(error), iterations: 0, warmup: 0 };
					console.error(`${scenario.name} / ${adapter.label} failed`, error);
				}
				completedTasks++;
				setProgress(completedTasks / totalTasks);
				// Yield to the event loop so the status/progress can paint and GC can run between implementations.
				await new Promise(resolve => setTimeout(resolve, 0));
			}
			renderSummary(results);
			renderDetails(results);
		}

		meta.finishedAt = new Date().toISOString();
		renderMeta(meta);
		const errors = results.reduce((total, result) => total + IMPL_ORDER.filter(id => result.impls[id]?.error).length, 0);
		console.table(
			results.map(result => {
				const row = { operation: result.name };
				for (const id of IMPL_ORDER) {
					const entry = result.impls[id];
					row[IMPL_LABELS[id]] = entry && !entry.error ? +entry.median.toFixed(3) : "error";
				}
				row["current/native"] = result.impls.tfsCurrent?.median && result.impls.native?.median ? +(result.impls.tfsCurrent.median / result.impls.native.median).toFixed(2) : "n/a";
				return row;
			}),
		);
		$("download").disabled = false;
		setStatus(errors ? `done (${errors} cell(s) failed; see details)` : "done");
		window.benchDone = true;
	} catch (error) {
		console.error(error);
		window.benchDone = true;
		setStatus(`failed: ${error?.message ?? error}`);
	} finally {
		$("run").disabled = false;
	}
};

$("download").addEventListener("click", downloadJson);
$("iterations").textContent = String(ITERATIONS);
$("run").addEventListener("click", run);
window.runBench = run;
window.benchDone = false;
