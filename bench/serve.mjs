// Minimal static server for the benchmark page.
// Usage: node bench/serve.mjs [port]  (or: npm run bench)
// Serves the repository root so /bench/ can load dist/web/tfs.js and bench/vendor/*.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.argv[2] ?? process.env.PORT ?? 8765);
const types = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".txt": "text/plain; charset=utf-8",
};

const server = http.createServer((req, res) => {
	let urlPath;
	try {
		urlPath = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
	} catch {
		res.writeHead(400).end("bad request");
		return;
	}
	const relative = urlPath.endsWith("/") ? `${urlPath}index.html` : urlPath;
	const file = path.resolve(root, `.${relative}`);
	if (file !== root && !file.startsWith(`${root}${path.sep}`)) {
		res.writeHead(403).end("forbidden");
		return;
	}
	fs.stat(file, (statError, stats) => {
		if (statError || !stats.isFile()) {
			res.writeHead(404).end("not found");
			return;
		}
		res.writeHead(200, {
			"Content-Type": types[path.extname(file).toLowerCase()] ?? "application/octet-stream",
			"Content-Length": stats.size,
			"Cache-Control": "no-store",
		});
		fs.createReadStream(file).pipe(res);
	});
});

server.listen(port, () => {
	console.log(`TFS benchmark server running at http://localhost:${port}/bench/`);
});
