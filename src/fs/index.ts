import { Buffer } from "buffer";
import { Shell } from "../shell";
import { createError, Errors, genError } from "./errors";
import { initializeMetadata, type MetadataUpdates, TSD_FILE, updateMetadata } from "./metadata";

const BINARY_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "mp3", "wav", "ogg", "flac", "m4a", "aac", "mp4", "m4v", "mov", "avi", "mkv", "webm", "pdf", "zip", "tar", "gz", "tgz", "7z", "rar", "exe", "dll", "class", "bin", "idx", "pack"]);
const INTERNAL_METADATA_FILES = new Set([".TFS_STORE", ".TSD"]);
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const isArrayBufferView = (value: unknown): value is ArrayBufferView => ArrayBuffer.isView(value);
const APPEND_REWRITE_LIMIT = 4 * 1024 * 1024;
const toBytes = (data: string | ArrayBuffer | ArrayBufferView): Uint8Array => {
	if (typeof data === "string") return TEXT_ENCODER.encode(data);
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
};

export interface FSStats {
	name: string;
	size: number;
	type: string;
	// Non-Standard but should be included
	mime: string;
	ctime: Date | number;
	mtime: Date | number;
	atime: Date | number;
	atimeMs: number;
	ctimeMs: number;
	mtimeMs: number;
	dev: string;
	isSymbolicLink: () => boolean;
	isDirectory: () => boolean;
	isFile: () => boolean;
	uid: number;
	gid: number;
	mode: number;
}

export const FSConstants = {
	O_RDONLY: 0,
	O_WRONLY: 1,
	O_RDWR: 2,
	S_IFMT: 61440,
	S_IFREG: 32768,
	S_IFDIR: 16384,
	S_IFCHR: 8192,
	S_IFBLK: 24576,
	S_IFIFO: 4096,
	S_IFLNK: 40960,
	S_IFSOCK: 49152,
	O_CREAT: 512,
	O_EXCL: 2048,
	O_NOCTTY: 131072,
	O_TRUNC: 1024,
	O_APPEND: 8,
	O_DIRECTORY: 1048576,
	O_NOFOLLOW: 256,
	O_SYNC: 128,
	O_DSYNC: 4194304,
	O_SYMLINK: 2097152,
	O_NONBLOCK: 4,
	S_IRWXU: 448,
	S_IRUSR: 256,
	S_IWUSR: 128,
	S_IXUSR: 64,
	S_IRWXG: 56,
	S_IRGRP: 32,
	S_IWGRP: 16,
	S_IXGRP: 8,
	S_IRWXO: 7,
	S_IROTH: 4,
	S_IWOTH: 2,
	S_IXOTH: 1,
	F_OK: 0,
	R_OK: 4,
	W_OK: 2,
	X_OK: 1,
	UV_FS_COPYFILE_EXCL: 1,
	COPYFILE_EXCL: 1,
};

export const fdS = Symbol.for("TFSFD");
export type TFSFD = {
	fd: number;
	[fdS]: string;
};

export const updMeta = async (handle: FileSystemDirectoryHandle, perms?: MetadataUpdates): Promise<void> => {
	await updateMetadata(handle, perms);
};

/**
 * The TFS File System Operations Class
 */
export class FS {
	handle: FileSystemDirectoryHandle;
	currPath: string;
	shell: Shell;
	perms: { [key: string]: { perms: string[]; uid: number; gid: number } } = {};
	readonly ready: Promise<void>;
	constants = FSConstants;
	errors: typeof Errors = Errors;
	private fdCounter = 0;
	private openFiles: Map<number, { handle: FileSystemFileHandle; path: string; flags: string }> = new Map();
	private readonly directoryHandleCache = new Map<string, Promise<FileSystemDirectoryHandle>>();
	private readonly symlinkCache = new Map<string, boolean>();
	private readonly packIdx = "ff744f63";

	constructor(handle: FileSystemDirectoryHandle) {
		this.handle = handle;
		this.currPath = "/";
		this.shell = new Shell(this.handle, this);
		this.ready = initializeMetadata(this.handle)
			.then(state => {
				this.perms = state.perms;
			})
			.catch(error => {
				this.perms = {};
				console.error("[TFS.metadata] initialization failed", genError(error, TSD_FILE));
			});
	}

	private async validatePackIndexEntries(dirPath: string, entries: string[]): Promise<string[]> {
		const normalizedDir = this.normalizePath(dirPath);
		if (!normalizedDir.endsWith("/objects/pack")) return entries;
		const validated = await Promise.all(
			entries.map(async name => {
				if (!name.endsWith(".idx")) return name;
				const idxPath = `${normalizedDir}/${name}`;
				try {
					const data = await this.promises.readFile(idxPath, { encoding: null });
					const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
					const magic = bytes.subarray(0, 4).toString("hex");
					if (magic === this.packIdx) return name;
					const packName = name.replace(/idx$/, "pack");
					const packPath = `${normalizedDir}/${packName}`;
					console.warn("[TFS.readdir] removing corrupt pack index", idxPath, "magic", magic);
					this.unlink(idxPath, () => {});
					this.unlink(packPath, () => {});
					return null;
				} catch (err) {
					console.warn("[TFS.readdir] excluding unreadable pack index", idxPath, genError(err, idxPath));
					return null;
				}
			}),
		);
		return validated.filter((x): x is string => typeof x === "string");
	}

	private splitPath(path: string): string[] {
		return path.split("/").filter(Boolean);
	}

	private clearDirectoryCache(path: string) {
		const normalizedPath = this.normalizePath(path);
		for (const key of Array.from(this.directoryHandleCache.keys())) {
			if (key === normalizedPath || key.startsWith(normalizedPath + "/")) {
				this.directoryHandleCache.delete(key);
			}
		}
	}

	private clearSymlinkCache(path: string) {
		const normalizedPath = this.normalizePath(path);
		this.symlinkCache.delete(normalizedPath);
		for (const key of Array.from(this.symlinkCache.keys())) {
			if (key.startsWith(`${normalizedPath}/`)) {
				this.symlinkCache.delete(key);
			}
		}
	}

	/** Clears cached directory handles after the backing store is reformatted. */
	clearCaches() {
		this.directoryHandleCache.clear();
		this.symlinkCache.clear();
	}

	private getDirectoryHandleForPath(path: string, create = false): Promise<FileSystemDirectoryHandle> {
		const normalizedPath = this.normalizePath(path);
		if (normalizedPath === "/") return Promise.resolve(this.handle);
		const cached = this.directoryHandleCache.get(normalizedPath);
		if (cached) return cached;
		const parts = this.splitPath(normalizedPath);
		// Walk from the deepest cached ancestor so repeated operations do not re-resolve from the root.
		let basePromise: Promise<FileSystemDirectoryHandle> = Promise.resolve(this.handle);
		let basePath = "";
		let startIndex = 0;
		let ancestor = normalizedPath;
		for (let index = parts.length - 1; index >= 1; index--) {
			ancestor = ancestor.slice(0, ancestor.lastIndexOf("/"));
			const ancestorPromise = this.directoryHandleCache.get(ancestor);
			if (ancestorPromise) {
				basePromise = ancestorPromise;
				basePath = ancestor;
				startIndex = index;
				break;
			}
		}
		let dirPromise = basePromise;
		let currentPath = basePath;
		for (let index = startIndex; index < parts.length; index++) {
			const part = parts[index];
			if (part === undefined) continue;
			currentPath = `${currentPath}/${part}`;
			const parentPromise = dirPromise;
			dirPromise = parentPromise.then(dirHandle => dirHandle.getDirectoryHandle(part, { create }));
			const pending = dirPromise;
			this.directoryHandleCache.set(currentPath, pending);
			pending.catch(() => {
				if (this.directoryHandleCache.get(currentPath) === pending) this.directoryHandleCache.delete(currentPath);
			});
		}
		return dirPromise;
	}

	private splitParent(normalizedPath: string): { parentPath: string; name: string } {
		const index = normalizedPath.lastIndexOf("/");
		if (index <= 0) return { parentPath: "/", name: normalizedPath.slice(index + 1) };
		return { parentPath: normalizedPath.slice(0, index), name: normalizedPath.slice(index + 1) };
	}

	private async readSymlinkTarget(file: File): Promise<RegExpExecArray | null> {
		if (file.size < 14) return null;
		const head = await file.slice(0, 8).text();
		if (head !== "symlink:") return null;
		const text = await file.slice(0, 4096).text();
		return /^symlink:(.+?):(file|dir|junction)$/.exec(text);
	}

	private async detectSymlink(file: File, normalizedPath: string): Promise<RegExpExecArray | null> {
		if (this.symlinkCache.get(normalizedPath) === false) return null;
		const match = await this.readSymlinkTarget(file);
		this.symlinkCache.set(normalizedPath, match !== null);
		return match;
	}

	/**
	 * Normalizes the given path, resolving relative segments like "." and "..".
	 * If `currPath` is provided, it is used as the base for relative paths.
	 * @param path - The absolute or relative path to normalize.
	 * @param currPath - (Optional) The current working directory to resolve relative paths against.
	 * @returns The normalized absolute path as a string.
	 * @example
	 * // In this example currPath is "/home/user"
	 * tfs.fs.normalizePath("documents/file.txt") // "/home/user/documents/file.txt"
	 * tfs.fs.normalizePath("../file.txt", "/home/user/documents") // "/home/user/file.txt"
	 */
	normalizePath(path: string, currPath?: string): string {
		if (currPath) this.currPath = currPath;
		if (!path) return this.currPath;
		if (path.charCodeAt(0) === 47) {
			// Already-normalized absolute paths are the common case; avoid allocating segments.
			const isSimple = path === "/" || (path.charCodeAt(path.length - 1) !== 47 && !path.includes("//") && !path.includes("/."));
			if (isSimple) return path;
		} else {
			path = `${this.currPath}/${path}`;
		}

		const parts = path.split("/").filter(Boolean);
		const stack: string[] = [];

		for (const part of parts) {
			if (part === "." || part === "") continue;
			if (part === "..") {
				if (stack.length > 0) stack.pop();
			} else {
				stack.push(part);
			}
		}

		let newPath = "/" + stack.join("/");
		if (newPath === "//") newPath = "/";

		return newPath;
	}

	/**
	 * Writes data to a file at the specified path. If the file or any parent directories do not exist, they are created.
	 * @param file - The absolute or relative path to the file to write.
	 * @param content - The content to write to the file. Can be a string, ArrayBuffer, or Blob.
	 * @param type - The type of data being written: "utf8" for string, "arraybuffer" for ArrayBuffer, "blob" for Blob, or "base64" for a base64-encoded string. Defaults to "utf8".
	 * @param callback - Optional callback function called when the operation completes. Receives an error if one occurs, or null on success.
	 * @example
	 * tfs.fs.writeFile("/documents/file.txt", "Hello, World!", (err) => {
	 *   if (err) throw err;
	 *   console.log("File written successfully!");
	 * });
	 *
	 * // You can also specify the type of content being written:
	 * tfs.fs.writeFile("/documents/file.txt", "Hello, World!", "utf8", (err) => {
	 *   if (err) throw err;
	 *   console.log("File written successfully!");
	 * });
	 */
	writeFile(
		file: string,
		content: string | ArrayBuffer | Blob | Uint8Array,
		torb?: "utf8" | "base64" | "arraybuffer" | "blob" | { encoding?: "utf8" | "base64" | "arraybuffer" | "blob" | "buffer" | "binary" | null | string; mode?: number; flag?: string } | ((err: Error | null) => void),
		callback?: (err: Error | null) => void,
	) {
		let encoding: "utf8" | "base64" | "arraybuffer" | "blob" = "utf8";
		let cb: (err: Error | null) => void;
		const inferFromContent = torb === undefined || typeof torb === "function" || (typeof torb === "object" && torb !== null && typeof torb.encoding === "undefined");
		if (typeof torb === "function") {
			cb = torb;
		} else if (typeof torb === "object" && torb !== null) {
			const enc = torb.encoding;
			if (enc === "arraybuffer" || enc === "blob" || enc === "base64" || enc === "utf8") {
				encoding = enc;
			} else if (enc === null || enc === undefined || enc === "buffer" || enc === "binary") {
				encoding = typeof content === "string" ? "utf8" : "arraybuffer";
			}
			cb = callback!;
		} else {
			encoding = torb || "utf8";
			cb = callback!;
		}
		const normalizedPath = this.normalizePath(file);
		const isGitPackPath = normalizedPath.includes("/objects/pack/") && (normalizedPath.endsWith(".idx") || normalizedPath.endsWith(".pack"));
		if (normalizedPath in this.perms && this.perms[normalizedPath] && !(this.perms[normalizedPath].perms.includes("w") || this.perms[normalizedPath].perms.includes("a"))) {
			if (cb && typeof cb === "function") cb(genError("SecurityError", normalizedPath));
			return;
		}
		const { parentPath, name: fileName } = this.splitParent(normalizedPath);
		this.getDirectoryHandleForPath(parentPath, true)
			.then(dirHandle => dirHandle.getFileHandle(fileName, { create: true }))
			.then(fileHandle => fileHandle.createWritable())
			.then(async writable => {
				let toWrite: string | ArrayBuffer | ArrayBufferView | Blob;
				if (isGitPackPath) {
					encoding = "arraybuffer";
				}
				if (inferFromContent) {
					if (typeof content === "string") {
						if (isGitPackPath) {
							const bytes = new Uint8Array(content.length);
							for (let i = 0; i < content.length; i++) bytes[i] = content.charCodeAt(i) & 0xff;
							toWrite = bytes.buffer;
							encoding = "arraybuffer";
						} else {
							toWrite = content;
							encoding = "utf8";
						}
					} else if (content instanceof ArrayBuffer) {
						toWrite = content;
						encoding = "arraybuffer";
					} else if (isArrayBufferView(content)) {
						toWrite = content;
						encoding = "arraybuffer";
					} else if (content instanceof Blob) {
						toWrite = content;
						encoding = "blob";
					} else {
						toWrite = String(content);
						encoding = "utf8";
					}
				} else {
					switch (encoding) {
						case "arraybuffer":
							if (typeof content === "string") {
								if (isGitPackPath) {
									const bytes = new Uint8Array(content.length);
									for (let i = 0; i < content.length; i++) bytes[i] = content.charCodeAt(i) & 0xff;
									toWrite = bytes.buffer;
								} else {
									toWrite = TEXT_ENCODER.encode(content);
								}
							} else if (content instanceof ArrayBuffer) {
								toWrite = content;
							} else if (isArrayBufferView(content)) {
								toWrite = content;
							} else if (content instanceof Blob) {
								toWrite = await content.arrayBuffer();
							} else {
								toWrite = new ArrayBuffer(0);
							}
							break;
						case "blob":
							if (content instanceof Blob) {
								toWrite = content;
							} else if (typeof content === "string" || content instanceof ArrayBuffer || content instanceof Uint8Array) {
								// @ts-expect-error
								toWrite = new Blob([content]);
							} else {
								toWrite = new Blob([]);
							}
							break;
						case "base64":
							if (typeof content === "string") {
								const binary = atob(content);
								const len = binary.length;
								const bytes = new Uint8Array(len);
								for (let i = 0; i < len; i++) {
									bytes[i] = binary.charCodeAt(i);
								}
								toWrite = bytes.buffer;
							} else if (content instanceof ArrayBuffer) {
								toWrite = content;
							} else if (isArrayBufferView(content)) {
								toWrite = content;
							} else if (content instanceof Blob) {
								toWrite = await content.arrayBuffer();
							} else {
								toWrite = new ArrayBuffer(0);
							}
							break;
						case "utf8":
						default:
							if (typeof content === "string") {
								toWrite = content;
							} else if (content instanceof ArrayBuffer) {
								toWrite = TEXT_DECODER.decode(content);
							} else if (isArrayBufferView(content)) {
								toWrite = TEXT_DECODER.decode(content);
							} else if (content instanceof Blob) {
								toWrite = await content.text();
							} else {
								toWrite = String(content);
							}
					}
				}
				// @ts-expect-error
				await writable.write(toWrite);
				await writable.close();
				this.symlinkCache.delete(normalizedPath);
				if (!this.perms[normalizedPath]) {
					const entry = { perms: ["a"], uid: 0, gid: 0 };
					await updMeta(this.handle, { [normalizedPath]: entry });
					this.perms[normalizedPath] = entry;
				}
			})
			.then(() => {
				if (cb && typeof cb === "function") cb(null);
			})
			.catch(err => {
				if (cb && typeof cb === "function") cb(genError(err, normalizedPath));
			});
	}

	/**
	 * Reads the contents of a file at the specified path.
	 * @param file - The absolute or relative path to the file to read.
	 * @param type - The type of data to return: "utf8" for string, "arraybuffer" for ArrayBuffer, "blob" for Blob, or "base64" for a base64-encoded string.
	 * @param callback - Callback function called with the result. Receives an error (or null) and the file data.
	 * @example
	 * tfs.fs.readFile("/documents/file.txt", "utf8", (err, data) => {
	 *   if (err) throw err;
	 *   console.log("File contents:", data);
	 * });
	 *
	 * // You can also call it without specifying the type, in which case it defaults to "utf8":
	 * tfs.fs.readFile("/documents/file.txt", (err, data) => {
	 *   if (err) throw err;
	 *   console.log("File contents:", data);
	 * });
	 */
	readFile(file: string, fTypeorcb: "utf8" | "arraybuffer" | "blob" | "base64" | ((err: Error | null, data: any) => void) | { encoding?: "utf8" | "arraybuffer" | "blob" | "base64" | "buffer" | "binary" | null | string }, callback?: (err: Error | null, data: any) => void) {
		let type: "utf8" | "arraybuffer" | "blob" | "base64" = "utf8";
		const isOptionsObjectRead = typeof fTypeorcb === "object" && fTypeorcb !== null;
		const originalFile = String(file || "");
		const normalizedPath = this.normalizePath(file);
		const rootRelativePath = originalFile.startsWith("/") ? normalizedPath : `/${originalFile.replace(/^\/+/, "")}`;
		if (typeof fTypeorcb === "string") {
			type = fTypeorcb;
		} else if (typeof fTypeorcb === "object" && fTypeorcb !== null) {
			const encoding = fTypeorcb.encoding;
			if (encoding === null || encoding === undefined || encoding === "buffer" || encoding === "binary") {
				type = "arraybuffer";
			} else {
				type = encoding as "utf8" | "arraybuffer" | "blob" | "base64";
			}
		} else {
			const ext = (normalizedPath.split("?")[0]?.split("#")[0]?.split(".").pop() || "").toLowerCase();
			type = BINARY_EXTENSIONS.has(ext) || normalizedPath.includes("/objects/") || normalizedPath.includes("/objects/pack/") ? "arraybuffer" : "utf8";
		}
		let cb: (err: Error | null, data: any) => void;
		if (typeof fTypeorcb === "string" || typeof fTypeorcb === "object") {
			cb = callback!;
		} else {
			cb = fTypeorcb as (err: Error | null, data: any) => void;
		}
		if (normalizedPath in this.perms && this.perms[normalizedPath] && !(this.perms[normalizedPath].perms.includes("r") || this.perms[normalizedPath].perms.includes("a"))) {
			if (cb && typeof cb === "function") cb(genError("SecurityError", normalizedPath), null);
			return;
		}
		const { parentPath, name: fileName } = this.splitParent(normalizedPath);
		this.getDirectoryHandleForPath(parentPath)
			.then(dirHandle => dirHandle.getFileHandle(fileName))
			.then(fileHandle => fileHandle.getFile())
			.then(file => {
				if (type === "arraybuffer") {
					file.arrayBuffer()
						.then(data => {
							const payload = isOptionsObjectRead ? Buffer.from(data) : data;
							if (cb && typeof cb === "function") cb(null, payload);
						})
						.catch(err => {
							if (cb && typeof cb === "function") cb(genError(err, file.name), null);
						});
					return;
				}
				if (type === "blob") {
					if (cb && typeof cb === "function") cb(null, file);
					return;
				}
				if (type === "base64") {
					const reader = new FileReader();
					reader.onload = () => {
						if (cb && typeof cb === "function") cb(null, reader.result);
					};
					reader.onerror = err => {
						if (cb && typeof cb === "function") cb(genError(err, file.name), null);
					};
					reader.readAsDataURL(file);
					return;
				}

				file.text()
					.then(text => {
						const isSymlink = /^symlink:(.+?):(file|dir|junction)$/.exec(text);
						if (isSymlink) {
							const target = isSymlink[1];
							const linkType = isSymlink[2];
							if (linkType === "file") {
								this.readFile(target as string, type, cb);
							} else {
								if (cb && typeof cb === "function") cb(genError(new Error("TypeMismatchError"), file.name), null);
							}
							return;
						}
						if (cb && typeof cb === "function") cb(null, text);
					})
					.catch(err => {
						if (cb && typeof cb === "function") cb(genError(err, file.name), null);
					});
			})
			.catch(err => {
				if (!originalFile.startsWith("/") && rootRelativePath !== normalizedPath && (err?.name === "NotFoundError" || err?.name === "TypeMismatchError")) {
					this.readFile(rootRelativePath, fTypeorcb as any, callback as any);
					return;
				}
				if (normalizedPath.includes("/objects/pack/") && (normalizedPath.endsWith(".idx") || normalizedPath.endsWith(".pack"))) {
					console.error("[TFS.readFile] open/getFile failed", normalizedPath, genError(err, normalizedPath));
				}
				if (cb && typeof cb === "function") cb(genError(err, normalizedPath), null);
			});
	}

	/**
	 * Creates a directory at the specified path
	 * @param dir - The absolute or relative path of the directory to create.
	 * @param callback - Optional callback function called when the operation completes. Receives an error if one occurs, or null on success.
	 * @example
	 * tfs.fs.mkdir("/documents/newFolder", (err) => {
	 *   if (err) throw err;
	 *   console.log("Directory created successfully!");
	 * });
	 */
	mkdir(dir: string, callback?: (err: Error | null) => void) {
		const normalizedPath = this.normalizePath(dir);
		this.getDirectoryHandleForPath(normalizedPath, true)
			.then(async () => {
				const entry = { perms: ["a"], uid: 0, gid: 0 };
				await updMeta(this.handle, { [normalizedPath]: entry });
				this.perms[normalizedPath] = entry;
				callback?.(null);
			})
			.catch(err => callback?.(genError(err, dir)));
	}

	/**
	 * Reads the contents of a directory.
	 * @param dir - The absolute or relative path of the directory to read.
	 * @param callback - Callback function called with the result. Receives an error (or null) and the directory contents.
	 * @returns An array of file and directory names in the specified directory.
	 * @example
	 * tfs.fs.readdir("/documents", (err, files) => {
	 *   if (err) throw err;
	 *   console.log(files);
	 * });
	 */
	readdir(dir: string, optsorcb: typeof callback | { recursive?: boolean }, callback?: (err: Error | null, data: any) => void) {
		const cb = typeof optsorcb === "function" ? optsorcb : callback!;
		const options = typeof optsorcb === "object" ? optsorcb : null;
		const normalizedPath = this.normalizePath(dir);
		this.getDirectoryHandleForPath(normalizedPath)
			.then(dirHandle => {
				const entries: string[] = [];
				if (options && options.recursive) {
					(async () => {
						try {
							const out: string[] = [];
							const walk = async (baseHandle: FileSystemDirectoryHandle, relPrefix = "") => {
								for await (const [name, entryHandle] of baseHandle.entries()) {
									if (INTERNAL_METADATA_FILES.has(name)) continue;
									const rel = relPrefix ? `${relPrefix}/${name}` : name;
									out.push(rel);
									if (entryHandle.kind === "directory") {
										await walk(entryHandle as FileSystemDirectoryHandle, rel);
									}
								}
							};
							await walk(dirHandle);
							cb(null, out);
						} catch (err) {
							cb(genError(err, dir), null);
						}
					})();
					return;
				}
				(async () => {
					try {
						for await (const [name] of dirHandle.entries()) {
							if (!INTERNAL_METADATA_FILES.has(name)) entries.push(name);
						}
						this.validatePackIndexEntries(normalizedPath, entries)
							.then(validEntries => cb(null, validEntries))
							.catch(err => cb(genError(err, dir), null));
					} catch (err) {
						cb(genError(err, dir), null);
					}
				})();
			})
			.catch(err => {
				cb(genError(err, dir), null);
			});
	}

	/**
	 * Retrieves information about a file or directory.
	 * @param path - The absolute or relative path of the file or directory to retrieve information for.
	 * @param callback - Callback function called with the result. Receives an error (or null) and the file/directory information.
	 * @returns An object containing the name, size, mime type of the file or just as directory, lastModified timestamp and also the methods: isSymbolicLink, isDirectory, isFile which return booleans.
	 * @example
	 * tfs.fs.stat("/documents/file.txt", (err, stats) => {
	 *   if (err) throw err;
	 *   console.log(stats);
	 * });
	 */
	stat(path: string, callback: (err: Error | null, stats?: FSStats | null) => void) {
		const normalizedPath = this.normalizePath(path);
		if (normalizedPath === "/") {
			callback(null, {
				name: "/",
				size: 0,
				mime: "DIRECTORY",
				type: "DIRECTORY",
				ctime: 0,
				mtime: 0,
				atime: new Date(),
				atimeMs: new Date().getTime(),
				ctimeMs: 0,
				mtimeMs: 0,
				dev: "OPFS",
				isSymbolicLink: () => false,
				isDirectory: () => true,
				isFile: () => false,
				uid: 0,
				gid: 0,
				mode: 0o40755,
			});
			return;
		}
		const { parentPath, name: lastPart } = this.splitParent(normalizedPath);
		const perms = this.perms[normalizedPath];
		let perm: number;
		if (perms && perms.perms.includes("a")) {
			perm = 0o100700;
		} else if (perms && perms.perms.includes("w")) {
			perm = 0o100200;
		} else if (perms && perms.perms.includes("r")) {
			perm = 0o100400;
		} else {
			perm = 0o100644;
		}
		this.getDirectoryHandleForPath(parentPath)
			.then(dirHandle =>
				dirHandle
					.getFileHandle(lastPart as string)
					.then(fileHandle =>
						fileHandle.getFile().then(file =>
							this.detectSymlink(file, normalizedPath).then(isSymlink => {
								if (isSymlink) {
									const target = isSymlink[1];
									this.stat(target as string, (err, stats) => {
										if (err) {
											callback(genError(err, target), null);
										} else if (stats) {
											callback(null, {
												...stats,
												dev: "OPFS",
												mime: "application/symlink",
												type: "SYMLINK",
												isSymbolicLink: () => true,
												isDirectory: () => stats.type === "DIRECTORY",
												isFile: () => stats.type !== "DIRECTORY",
												mode: this.perms[normalizedPath]?.uid! || 0o120777,
												atime: new Date(),
												atimeMs: new Date().getTime(),
											});
										}
									});
								} else {
									callback(null, {
										name: file.name,
										size: file.size,
										mime: file.type,
										type: file.type === "DIRECTORY" ? "DIRECTORY" : "FILE",
										ctime: new Date(file.lastModified),
										mtime: new Date(file.lastModified),
										atime: new Date(),
										ctimeMs: file.lastModified,
										mtimeMs: file.lastModified,
										atimeMs: new Date().getTime(),
										dev: "OPFS",
										isSymbolicLink: () => false,
										isDirectory: () => file.type === "DIRECTORY",
										isFile: () => file.type !== "DIRECTORY",
										uid: 0,
										gid: 0,
										mode: perm,
									});
								}
							}),
						),
					)
					.catch(err => {
						if (err && err.name === "NotFoundError") {
							dirHandle
								.getDirectoryHandle(lastPart as string)
								.then(() =>
									callback(null, {
										name: lastPart as string,
										size: 0,
										type: "DIRECTORY",
										mime: "DIRECTORY",
										ctime: 0,
										mtime: 0,
										atime: new Date(),
										atimeMs: new Date().getTime(),
										ctimeMs: 0,
										mtimeMs: 0,
										dev: "OPFS",
										isSymbolicLink: () => false,
										isDirectory: () => true,
										isFile: () => false,
										uid: 0,
										gid: 0,
										mode: perm,
									}),
								)
								.catch(dirErr => {
									callback(genError(dirErr, path), null);
								});
						} else if (err && err.name === "TypeMismatchError") {
							dirHandle
								.getDirectoryHandle(lastPart as string)
								.then(() =>
									callback(null, {
										name: lastPart as string,
										size: 0,
										type: "DIRECTORY",
										mime: "DIRECTORY",
										ctime: 0,
										mtime: 0,
										atime: new Date(),
										ctimeMs: 0,
										mtimeMs: 0,
										atimeMs: new Date().getTime(),
										dev: "OPFS",
										isSymbolicLink: () => false,
										isDirectory: () => true,
										isFile: () => false,
										uid: 0,
										gid: 0,
										mode: perm,
									}),
								)
								.catch(dirErr => {
									callback(genError(dirErr, path), null);
								});
						} else {
							callback(genError(err, path), null);
						}
					}),
			)
			.catch(err => {
				callback(genError(err, path), null);
			});
	}

	/**
	 * Retrieves information about a symlink or file/directory.
	 * @param path - The absolute or relative path of the symlink or file/directory to retrieve information for.
	 * @param callback - Callback function called with the result. Receives an error (or null) and the file/directory information.
	 * @returns An object containing the name, size, mime type of the file or just as directory, lastModified timestamp and also the methods: isSymbolicLink, isDirectory, isFile which return booleans.
	 * @example
	 * tfs.fs.lstat("/documents/file.txt", (err, stats) => {
	 *   if (err) throw err;
	 *   console.log(stats);
	 * });
	 */
	lstat(path: string, callback: (err: Error | null, stats?: FSStats | null) => void) {
		const normalizedPath = this.normalizePath(path);
		if (normalizedPath === "/") {
			callback(null, {
				name: "/",
				size: 0,
				type: "DIRECTORY",
				mime: "DIRECTORY",
				ctime: 0,
				mtime: 0,
				atime: new Date(),
				atimeMs: new Date().getTime(),
				ctimeMs: 0,
				mtimeMs: 0,
				dev: "OPFS",
				isSymbolicLink: () => false,
				isDirectory: () => true,
				isFile: () => false,
				uid: 0,
				gid: 0,
				mode: 0o40755,
			});
			return;
		}
		const { parentPath, name: lastPart } = this.splitParent(normalizedPath);
		const perms = this.perms[normalizedPath];
		let perm: number;
		if (perms && perms.perms.includes("a")) {
			perm = 0o100700;
		} else if (perms && perms.perms.includes("w")) {
			perm = 0o100200;
		} else if (perms && perms.perms.includes("r")) {
			perm = 0o100400;
		} else {
			perm = 0o100644;
		}
		this.getDirectoryHandleForPath(parentPath)
			.then(dirHandle =>
				dirHandle
					.getFileHandle(lastPart as string)
					.then(fileHandle =>
						fileHandle.getFile().then(file =>
							callback(null, {
								name: file.name,
								size: file.size,
								mime: file.type,
								type: file.type === "DIRECTORY" ? "DIRECTORY" : "FILE",
								ctime: new Date(file.lastModified),
								mtime: new Date(file.lastModified),
								atime: new Date(),
								ctimeMs: file.lastModified,
								mtimeMs: file.lastModified,
								atimeMs: new Date().getTime(),
								dev: "OPFS",
								isSymbolicLink: () => false,
								isDirectory: () => file.type === "DIRECTORY",
								isFile: () => file.type !== "DIRECTORY",
								uid: 0,
								gid: 0,
								mode: perm,
							}),
						),
					)
					.catch(err => {
						if (err && err.name === "NotFoundError") {
							dirHandle
								.getDirectoryHandle(lastPart as string)
								.then(() =>
									callback(null, {
										name: lastPart as string,
										size: 0,
										type: "DIRECTORY",
										mime: "DIRECTORY",
										ctime: 0,
										mtime: 0,
										atime: new Date(),
										ctimeMs: 0,
										mtimeMs: 0,
										atimeMs: new Date().getTime(),
										dev: "OPFS",
										isSymbolicLink: () => false,
										isDirectory: () => true,
										isFile: () => false,
										uid: 0,
										gid: 0,
										mode: perm,
									}),
								)
								.catch(dirErr => {
									callback(genError(dirErr, path), null);
								});
						} else if (err && err.name === "TypeMismatchError") {
							dirHandle
								.getDirectoryHandle(lastPart as string)
								.then(() =>
									callback(null, {
										name: lastPart as string,
										size: 0,
										type: "DIRECTORY",
										mime: "DIRECTORY",
										ctime: 0,
										mtime: 0,
										atime: new Date(),
										atimeMs: new Date().getTime(),
										ctimeMs: 0,
										mtimeMs: 0,
										dev: "OPFS",
										isSymbolicLink: () => false,
										isDirectory: () => true,
										isFile: () => false,
										uid: 0,
										gid: 0,
										mode: perm,
									}),
								)
								.catch(dirErr => {
									callback(genError(dirErr, path), null);
								});
						} else {
							callback(genError(err, path), null);
						}
					}),
			)
			.catch(err => {
				callback(genError(err, path), null);
			});
	}

	/**
	 * Appends data to a file. If the file does not exist, it is created.
	 * @param path - The absolute or relative path to the file to append data to.
	 * @param data - The data to append to the file.
	 * @param callback - The callback function to call when the operation is complete.
	 * @example
	 * tfs.fs.appendFile("/documents/file.txt", "Additional content", (err) => {
	 *   if (err) throw err;
	 *   console.log("Data appended successfully!");
	 * });
	 */
	appendFile(path: string, data: string | ArrayBuffer | ArrayBufferView, callback: (err: Error | null) => void) {
		const normalizedPath = this.normalizePath(path);
		if (normalizedPath in this.perms && this.perms[normalizedPath] && !(this.perms[normalizedPath].perms.includes("w") || this.perms[normalizedPath].perms.includes("a"))) {
			if (callback) callback(genError("SecurityError", normalizedPath));
			return;
		}
		if (typeof data !== "string" && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
			if (callback) callback(genError("invalid data type"));
			return;
		}
		const { parentPath, name: fileName } = this.splitParent(normalizedPath);
		const chunk = data as unknown as Parameters<FileSystemWritableFileStream["write"]>[0];
		(async () => {
			const dirHandle = await this.getDirectoryHandleForPath(parentPath, true);
			const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
			const file = await fileHandle.getFile();
			let appended = false;
			if (file.size === 0) {
				const writable = await fileHandle.createWritable();
				await writable.write(chunk);
				await writable.close();
				appended = true;
			} else if (file.size <= APPEND_REWRITE_LIMIT) {
				const existing = new Uint8Array(await file.arrayBuffer());
				const dataArray = toBytes(data);
				const combined = new Uint8Array(existing.length + dataArray.length);
				combined.set(existing, 0);
				combined.set(dataArray, existing.length);
				const writable = await fileHandle.createWritable();
				await writable.write(combined);
				await writable.close();
				appended = true;
			} else {
				let writable: FileSystemWritableFileStream | null = null;
				try {
					// Append in place instead of reading and rewriting a large file.
					writable = await fileHandle.createWritable({ keepExistingData: true });
					if (typeof writable.seek === "function") {
						await writable.seek(file.size);
						await writable.write(chunk);
						await writable.close();
						appended = true;
					} else {
						await writable.abort();
					}
				} catch {
					if (writable) {
						await writable.abort().catch(() => {});
					}
					appended = false;
				}
			}
			if (!appended) {
				const existing = await file.arrayBuffer();
				const dataArray = toBytes(data);
				const existingArray = new Uint8Array(existing);
				const combined = new Uint8Array(existingArray.length + dataArray.length);
				combined.set(existingArray, 0);
				combined.set(dataArray, existingArray.length);
				this.writeFile(normalizedPath, combined.buffer, "arraybuffer", err => {
					if (!err) this.symlinkCache.delete(normalizedPath);
					if (callback) callback(err);
				});
				return;
			}
			if (!this.perms[normalizedPath]) {
				const entry = { perms: ["a"], uid: 0, gid: 0 };
				await updMeta(this.handle, { [normalizedPath]: entry });
				this.perms[normalizedPath] = entry;
			}
			this.symlinkCache.delete(normalizedPath);
			if (callback) callback(null);
		})().catch(err => {
			if (callback) callback(genError(err, normalizedPath));
		});
	}

	/**
	 * Watches for changes to a file or directory.
	 * @param path - The absolute or relative path of the file or directory to watch.
	 * @param options - Options for the watcher (e.g., recursive).
	 * @param listener - Callback function called when a change is detected.
	 * @returns An object representing the watcher.
	 * @example
	 * const watcher = tfs.fs.watch("/documents", { recursive: true }, (event, filename) => {
	 *   console.log(`Event: ${event}, File: ${filename}`);
	 *   watcher.close();
	 * });
	 *
	 * // Alternatively you can also do it this way:
	 * const watcher = tfs.fs.watch("/documents");
	 * watcher.on('change', function(event, filename) {
	 *   console.log(`Event: ${event}, File: ${filename}`);
	 *   watcher.close();
	 * });
	 */
	watch(path: string, options?: { recursive?: boolean }, listener?: (event: "rename" | "change", filename: string) => void) {
		const normalizedPath = this.normalizePath(path);
		let closed = false;
		let prevSnapshot: Map<string, { size: number; lastModified: number; type: string }> = new Map();
		let initialized = false;
		const EventEmitter = class {
			private listeners: { [event in "rename" | "change"]?: Array<(event: "rename" | "change", filename: string) => void> } = {};
			on(event: "rename" | "change", cb: (event: "rename" | "change", filename: string) => void) {
				if (!this.listeners[event]) this.listeners[event] = [];
				this.listeners[event]!.push(cb);
			}
			emit(event: "rename" | "change", filename: string) {
				if (this.listeners[event]) {
					for (const cb of this.listeners[event]!) cb(event, filename);
				}
			}
			removeAllListeners() {
				this.listeners = {};
			}
		};
		const emitter = new EventEmitter();
		if (listener) {
			emitter.on("change", listener);
			emitter.on("rename", listener);
		}
		const scan = async () => {
			if (closed) return;
			const snapshot = new Map<string, { size: number; lastModified: number; type: string }>();
			const walk = async (dir: string) => {
				const entries: string[] = await this.promises.readdir(dir).catch(() => []);
				for (const entry of entries) {
					const fullPath = this.normalizePath(dir + "/" + entry);
					const stat = await this.promises.stat(fullPath).catch(() => null);
					if (stat) {
						snapshot.set(fullPath, { size: stat.size, lastModified: stat.mtimeMs, type: stat.type });
						if (options?.recursive && stat.type === "DIRECTORY") {
							await walk(fullPath);
						}
					}
				}
			};
			const stat = await this.promises.stat(normalizedPath).catch(() => null);
			if (stat) {
				snapshot.set(normalizedPath, { size: stat.size, lastModified: stat.mtimeMs, type: stat.type });
				if (options?.recursive && stat.type === "DIRECTORY") {
					await walk(normalizedPath);
				}
			}
			if (!initialized) {
				prevSnapshot = snapshot;
				initialized = true;
				return;
			}
			for (const [file, info] of snapshot) {
				if (!prevSnapshot.has(file)) {
					emitter.emit("rename", file);
				} else {
					const prev = prevSnapshot.get(file)!;
					if (info.size !== prev.size || info.lastModified !== prev.lastModified) {
						emitter.emit("change", file);
					}
				}
			}
			for (const file of prevSnapshot.keys()) {
				if (!snapshot.has(file)) {
					const stillExists = await this.promises.exists(file).catch(() => false);
					if (!stillExists) {
						emitter.emit("rename", file);
					}
				}
			}
			prevSnapshot = snapshot;
		};
		const interval: any = setInterval(scan, 500);
		const watcher = {
			on: (event: "rename" | "change", cb: (event: "rename" | "change", filename: string) => void) => {
				emitter.on(event, cb);
			},
			close: () => {
				closed = true;
				clearInterval(interval);
				emitter.removeAllListeners();
			},
		};
		scan();
		return watcher;
	}

	/**
	 * Deletes a file or symlink.
	 * @param path - The absolute or relative path of the file or symlink to delete.
	 * @param callback - Callback function called with the result. Receives an error (or null) if the deletion failed.
	 * @example
	 * tfs.fs.unlink("/documents/file.txt", (err) => {
	 *   if (err) throw err;
	 *   console.log("File deleted successfully!");
	 * });
	 */
	unlink(path: string, callback?: (err: Error | null) => void) {
		const normalizedPath = this.normalizePath(path);
		const { parentPath, name: fileName } = this.splitParent(normalizedPath);
		if (normalizedPath in this.perms && this.perms[normalizedPath] && !(this.perms[normalizedPath].perms.includes("w") || this.perms[normalizedPath].perms.includes("a"))) {
			if (callback) callback(genError("SecurityError", normalizedPath));
			return;
		}
		this.getDirectoryHandleForPath(parentPath)
			.then(dirHandle => {
				return dirHandle.removeEntry(fileName);
			})
			.then(async () => {
				await updMeta(this.handle, { [normalizedPath]: true });
				delete this.perms[normalizedPath];
				this.symlinkCache.delete(normalizedPath);
				if (callback) callback(null);
			})
			.catch(err => {
				if (callback) callback(genError(err, path));
			});
	}

	/**
	 * Deletes an empty directory.
	 * @param path - The absolute or relative path of the directory to delete.
	 * @param callback - Callback function called with the result. Receives an error (or null) if the deletion failed.
	 * @example
	 * tfs.fs.rmdir("/documents/oldFolder", (err) => {
	 *   if (err) throw err;
	 *   console.log("Directory deleted successfully!");
	 * });
	 */
	rmdir(path: string, optsorcb?: typeof callback | { recursive?: boolean }, callback?: (err: Error | null) => void) {
		const normalizedPath = this.normalizePath(path);
		const cb = typeof optsorcb === "function" ? optsorcb : callback!;
		const { parentPath, name: dirName } = this.splitParent(normalizedPath);
		if (normalizedPath in this.perms && this.perms[normalizedPath] && !(this.perms[normalizedPath].perms.includes("w") || this.perms[normalizedPath].perms.includes("a"))) {
			if (cb && typeof cb === "function") cb(genError("SecurityError", normalizedPath));
			return;
		}
		this.getDirectoryHandleForPath(parentPath)
			.then(dirHandle => {
				return dirHandle.removeEntry(dirName);
			})
			.then(async () => {
				await updMeta(this.handle, { [normalizedPath]: true });
				for (const key of Object.keys(this.perms)) {
					if (key === normalizedPath || key.startsWith(`${normalizedPath}/`)) delete this.perms[key];
				}
				this.clearDirectoryCache(normalizedPath);
				this.clearSymlinkCache(normalizedPath);
				if (cb && typeof cb === "function") cb(null);
			})
			.catch(err => {
				if (cb && typeof cb === "function") cb(genError(err, path));
			});
	}

	/**
	 * Renames a file or directory.
	 * @param oldPath - The absolute or relative path of the file or directory to rename.
	 * @param newPath - The new absolute or relative path for the file or directory.
	 * @param callback - Callback function called with the result. Receives an error (or null) if the rename failed.
	 * @example
	 * // Syntax is the same for renaming both files and directories
	 * tfs.fs.rename("/documents/oldName.txt", "/documents/newName.txt", (err) => {
	 *   if (err) throw err;
	 *   console.log("File renamed successfully!");
	 * });
	 */
	rename(oldPath: string, newPath: string, callback?: (err: Error | null) => void) {
		const oldP = this.normalizePath(oldPath);
		const newP = this.normalizePath(newPath);
		this.stat(oldP, (err, stats) => {
			if (err || !stats) {
				if (callback) callback(genError(err, oldP));
				return;
			}
			const moveMetaSingle = async (from: string, to: string) => {
				if (!this.perms[from]) return Promise.resolve();
				const entry = { ...this.perms[from] };
				await updMeta(this.handle, { [to]: entry, [from]: true });
				delete this.perms[from];
				this.perms[to] = entry;
			};
			if (stats.type === "DIRECTORY") {
				this.cp(oldP, newP, cpErr => {
					if (cpErr) {
						if (callback) callback(genError(cpErr, newP));
						return;
					}
					this.clearDirectoryCache(oldP);
					this.clearDirectoryCache(newP);
					this.clearSymlinkCache(oldP);
					this.clearSymlinkCache(newP);
					const updates: { [key: string]: any } = {};
					const dels: { [key: string]: boolean } = {};
					for (const key of Object.keys(this.perms)) {
						if (key === oldP || key.startsWith(oldP + "/")) {
							const newKey = key === oldP ? newP : newP + key.slice(oldP.length);
							updates[newKey] = { ...this.perms[key] };
							dels[key] = true;
						}
					}
					const metaPayload: { [key: string]: any } = { ...updates };
					for (const k of Object.keys(dels)) metaPayload[k] = true;
					const afterRm = () => {
						if (Object.keys(metaPayload).length === 0) {
							if (callback) callback(null);
							return;
						}
						updMeta(this.handle, metaPayload)
							.then(() => {
								for (const k of Object.keys(dels)) delete this.perms[k];
								for (const k of Object.keys(updates)) this.perms[k] = updates[k];
								if (callback) callback(null);
							})
							.catch(rmErr => {
								if (callback) callback(genError(rmErr, oldP));
							});
					};
					this.shell.promises
						.rm(oldP, { recursive: true })
						.then(() => {
							afterRm();
						})
						.catch(rmErr => {
							if (rmErr && (rmErr.code === "ENOENT" || rmErr.name === "NotFoundError")) {
								afterRm();
							} else {
								if (callback) callback(genError(rmErr, oldP));
							}
						});
				});
			} else {
				this.copyFile(oldP, newP, copyErr => {
					if (copyErr) {
						if (callback) callback(genError(copyErr, oldP));
						return;
					}
					if (this.perms[oldP]) {
						moveMetaSingle(oldP, newP)
							.then(() => {
								this.unlink(oldP, unlinkErr => {
									if (unlinkErr) {
										if (callback) callback(genError(unlinkErr, oldP));
									} else {
										if (callback) callback(null);
									}
								});
							})
							.catch(metaErr => {
								if (callback) callback(genError(metaErr, oldP));
							});
					} else {
						this.unlink(oldP, unlinkErr => {
							if (unlinkErr) {
								if (callback) callback(genError(unlinkErr, oldP));
							} else {
								if (callback) callback(null);
							}
						});
					}
				});
			}
		});
	}

	/**
	 * Checks if a file or directory exists at the specified path.
	 * @param path - The absolute or relative path to check for existence.
	 * @param callback - Optional callback function called with the result. Receives true if the file/directory exists, false otherwise.
	 * @returns True if the file or directory exists, false otherwise.
	 * @example
	 * tfs.fs.exists("/documents/file.txt", (exists) => {
	 *   console.log("File exists:", exists);
	 * });
	 */
	exists(path: string, callback?: (exists: boolean) => void) {
		const normalizedPath = this.normalizePath(path);
		this.stat(normalizedPath, (err, _) => {
			if (err) {
				if (callback) callback(false);
			} else {
				if (callback) callback(true);
			}
		});
	}

	/**
	 * Creates a symbolic link.
	 * @param target - The target path the symlink points to.
	 * @param path - The absolute or relative path where the symlink should be created.
	 * @param type - (Optional) The type of the symlink: "file", "dir", or "junction". Defaults to "file".
	 * @param callback - Optional callback function called when the operation completes. Receives an error if one occurs, or null on success.
	 */
	symlink(target: string, path: string, type?: "file" | "dir" | "junction", callback?: (err: Error | null) => void) {
		const symlinkType = type || "file";
		this.writeFile(path, `symlink:${target}:${symlinkType}`, "utf8", (err: Error | null) => {
			if (err) {
				if (callback) callback(genError(err, path));
			} else {
				this.symlinkCache.set(this.normalizePath(path), true);
				if (callback) callback(null);
			}
		});
	}

	/**
	 * Checks the accessibility of a file or directory at the given path with the specified mode.
	 * @param path - The path to the file or directory to check.
	 * @param mode - The accessibility mode to check (defaults to `this.constants.F_OK`). Can be a combination of `F_OK`, `R_OK`, `W_OK`, and `X_OK`.
	 * @param callback - Optional callback function that receives an error if access is denied or the path does not exist, or `null` if access is allowed.
	 * @example
	 * tfs.fs.access("/documents/file.txt", tfs.fs.constants.R_OK | tfs.fs.constants.W_OK, (err) => {
	 *   if (err) {
	 *     console.error(`Access denied or file does not exist: ${err}`);
	 *   } else {
	 *     console.log("Access granted");
	 *   }
	 * });
	 */
	access(path: string, mode: number = this.constants.F_OK, callback?: (err: Error | null) => void) {
		const normalizedPath = this.normalizePath(path);
		const perms = this.perms[normalizedPath];
		if (!perms) {
			this.exists(normalizedPath, exists => {
				if (callback) callback(exists ? null : genError("NotFoundError", normalizedPath));
			});
			return;
		}
		let allowed = true;
		if (mode & this.constants.R_OK) {
			allowed = allowed && (perms.perms.includes("r") || perms.perms.includes("a"));
		}
		if (mode & this.constants.W_OK) {
			allowed = allowed && (perms.perms.includes("w") || perms.perms.includes("a"));
		}
		if (mode & this.constants.X_OK) {
			allowed = allowed && perms.perms.includes("x");
		}
		if (callback) callback(allowed ? null : genError("SecurityError", normalizedPath));
	}

	/**
	 * Reads the target of a symbolic link.
	 * @param path - The absolute or relative path of the symlink to read.
	 * @param callback - Callback function called with the result. Receives an error (or null) and the target path of the symlink.
	 * @example
	 * tfs.fs.readlink("/documents/symlink.lnk", (err, target) => {
	 *   if (err) throw err;
	 *   console.log("Symlink points to:", target);
	 * });
	 */
	readlink(path: string, callback?: (err: Error | null, target: string | null) => void) {
		const normalizedPath = this.normalizePath(path);
		const { parentPath, name: fileName } = this.splitParent(normalizedPath);
		this.getDirectoryHandleForPath(parentPath)
			.then(dirHandle => dirHandle.getFileHandle(fileName))
			.then(fileHandle => fileHandle.getFile())
			.then(file => {
				file.text().then(text => {
					const isSymlink = /^symlink:(.+?):(file|dir|junction)$/.exec(text);
					if (isSymlink) {
						const target = isSymlink[1];
						if (callback) callback(null, target as string);
					}
				});
			})
			.catch(err => {
				if (callback) callback(genError(err, path), null);
			});
	}

	/**
	 * Creates a hard link.
	 * @param existingPath - The path to the existing file.
	 * @param newPath - The path where the hard link should be created.
	 * @param callback - Optional callback function called when the operation completes.
	 * @example
	 * tfs.fs.link("/documents/original.txt", "/documents/hardlink.txt", (err) => {
	 *   if (err) throw err;
	 *   console.log("Hard link created successfully!");
	 * });
	 */
	link(existingPath: string, newPath: string, callback?: (err: Error | null) => void) {
		const src = this.normalizePath(existingPath);
		const dest = this.normalizePath(newPath);
		if (src === dest) {
			if (callback) callback(createError("EEXIST", dest));
			return;
		}
		this.stat(src, (err, stats) => {
			if (err || !stats) {
				if (callback) callback(genError(err, src));
				return;
			}
			if (stats.type === "DIRECTORY") {
				if (callback) callback(createError("EISDIR", src));
				return;
			}
			this.stat(dest, (destErr, destStats) => {
				if (!destErr && destStats) {
					if (callback) callback(createError("EEXIST", dest));
					return;
				}
				if (destErr && destErr.name !== "NotFoundError" && (destErr as any).code !== "ENOENT") {
					if (callback) callback(destErr);
					return;
				}
				this.readFile(src, "arraybuffer", (readErr, data) => {
					if (readErr) {
						if (callback) callback(readErr);
						return;
					}
					this.writeFile(dest, data, "arraybuffer", writeErr => {
						if (writeErr) {
							if (callback) callback(writeErr);
							return;
						}
						if (this.perms[src]) {
							const entry = { ...this.perms[src] };
							updMeta(this.handle, { [dest]: entry })
								.then(() => {
									this.perms[dest] = entry;
									callback?.(null);
								})
								.catch(metaErr => callback?.(genError(metaErr, dest)));
							return;
						}
						callback?.(null);
					});
				});
			});
		});
	}

	/**
	 * Copies a file from one path to another.
	 * @param oldPath - The absolute or relative path of the file to copy.
	 * @param newPath - The absolute or relative path where the file should be copied to.
	 * @param callback - Optional callback function called when the operation completes. Receives an error if one occurs, or null on success.
	 * @example
	 * tfs.fs.copyFile("/documents/source.txt", "/documents/destination.txt", (err) => {
	 *   if (err) throw err;
	 *   console.log("File copied successfully!");
	 * });
	 */
	copyFile(oldPath: string, newPath: string, callback?: (err: Error | null) => void) {
		const oldP = this.normalizePath(oldPath);
		const newP = this.normalizePath(newPath);
		this.readFile(oldP, "arraybuffer", (err, data) => {
			if (err) {
				callback?.(genError(err, oldP));
				return;
			}
			this.writeFile(newP, data, "arraybuffer", callback);
		});
	}

	/**
	 * Copies a file or directory to a new location.
	 * @param oldPath - The absolute or relative path of the file or directory to copy.
	 * @param newPath - The absolute or relative path where the file or directory should be copied to.
	 * @param callback - Optional callback function called when the operation completes. Receives an error if one occurs, or null on success.
	 * @example
	 * tfs.fs.cp("/documents/sourceFolder", "/documents/destinationFolder", (err) => {
	 *   if (err) throw err;
	 *   console.log("Directory copied successfully!");
	 * });
	 */
	cp(oldPath: string, newPath: string, callback?: (err: Error | null) => void) {
		this.stat(oldPath, (err, stats) => {
			if (err || !stats) {
				if (callback) callback(genError(err, oldPath));
				return;
			}
			if (stats.type === "DIRECTORY") {
				this.mkdir(newPath, err => {
					if (err) {
						if (callback) callback(genError(err, newPath));
						return;
					}
					this.readdir(oldPath, (err, entries) => {
						if (err) {
							if (callback) callback(genError(err, oldPath));
							return;
						}
						let pending = entries.length;
						if (!pending) {
							if (callback) callback(null);
							return;
						}
						let errorOccurred = false;
						entries.forEach((entry: string) => {
							this.cp(this.normalizePath(oldPath + "/" + entry), this.normalizePath(newPath + "/" + entry), err => {
								if (errorOccurred) return;
								if (err) {
									errorOccurred = true;
									if (callback) callback(genError(err, oldPath + "/" + entry));
									return;
								}
								if (!--pending && callback) callback(null);
							});
						});
					});
				});
			} else {
				this.copyFile(oldPath, newPath, callback);
			}
		});
	}

	/**
	 * Changes the permissions of a file or directory.
	 * @param path - The path to the file or directory.
	 * @param mode - The new permissions mode.
	 * @param callback - Optional callback function called when the operation completes. Receives an error if one occurs, or null on success.
	 * @example
	 * tfs.fs.chmod("/documents/file.txt", 0o644, (err) => {
	 *   if (err) throw err;
	 *   console.log("Permissions changed successfully!");
	 * });
	 */
	chmod(path: string, mode: number, callback?: (err: Error | null) => void) {
		const normalizedPath = this.normalizePath(path);
		const permsEntry = this.perms[normalizedPath] || this.perms[path];
		if (!permsEntry) {
			if (callback) callback(genError("NotFoundError", normalizedPath));
			return;
		}
		const perms: string[] = [];
		if (mode & this.constants.S_IRUSR || mode & this.constants.S_IRGRP || mode & this.constants.S_IROTH) perms.push("r");
		if (mode & this.constants.S_IWUSR || mode & this.constants.S_IWGRP || mode & this.constants.S_IWOTH) perms.push("w");
		if (mode & this.constants.S_IXUSR || mode & this.constants.S_IXGRP || mode & this.constants.S_IXOTH) perms.push("x");
		if (mode & this.constants.O_APPEND) perms.push("a");
		const updatedEntry = { ...permsEntry, perms };
		updMeta(this.handle, { [normalizedPath]: updatedEntry })
			.then(() => {
				this.perms[normalizedPath] = updatedEntry;
				callback?.(null);
			})
			.catch(error => callback?.(genError(error, normalizedPath)));
	}

	/**
	 * Changes the ownership of a file or directory.
	 * @param path - The path to the file or directory.
	 * @param uid - The new user ID.
	 * @param gid - The new group ID.
	 * @param callback - Optional callback function called when the operation completes. Receives an error if one occurs, or null on success.
	 * @example
	 * tfs.fs.chown("/documents/file.txt", 1000, 1000, (err) => {
	 *   if (err) throw err;
	 *   console.log("Ownership changed successfully!");
	 * });
	 */
	chown(path: string, uid: number, gid: number, callback?: (err: Error | null) => void) {
		const normalizedPath = this.normalizePath(path);
		const permsEntry = this.perms[normalizedPath] || this.perms[path];
		if (!permsEntry) {
			if (callback) callback(genError("NotFoundError", normalizedPath));
			return;
		}
		const updatedEntry = { ...permsEntry, uid, gid };
		updMeta(this.handle, { [normalizedPath]: updatedEntry })
			.then(() => {
				this.perms[normalizedPath] = updatedEntry;
				callback?.(null);
			})
			.catch(error => callback?.(genError(error, normalizedPath)));
	}

	/**
	 * Checks if the current user has execute (x), access (a), or read (r) permissions for the given path.
	 * Returns true if any of those permissions are present, similar to NodeFS's fs.access.
	 * @param path - The path to check permissions for.
	 * @example
	 * const canExecute = tfs.fs.getxattr("/documents/file.txt");
	 * console.log("Can execute/access/read:", canExecute);
	 */
	getxattr(path: string, callback?: (canAccess: boolean) => void) {
		const normalizedPath = this.normalizePath(path);
		const perms = this.perms[normalizedPath];
		if (!perms || !Array.isArray(perms.perms)) return false;
		const canAccess = perms.perms.includes("x") || perms.perms.includes("a") || perms.perms.includes("r");
		if (callback) callback(canAccess);
	}

	/**
	 * Sets an extended attribute for the given path.
	 * @param path - The path to set the attribute for.
	 * @param value - The value of the attribute.
	 * @param callback - Optional callback function called when the operation completes. Receives an error if one occurs, or null on success.
	 * @example
	 * tfs.fs.setxattr("/documents/file.txt", "user.comment", (err) => {
	 *   if (err) throw err;
	 *   console.log("Attribute set successfully!");
	 * });
	 */
	setxattr(path: string, value: string, callback?: (err: Error | null) => void) {
		const normalizedPath = this.normalizePath(path);
		const perms = this.perms[normalizedPath];
		if (!perms || !Array.isArray(perms.perms)) {
			if (callback) callback(genError("NotFoundError", normalizedPath));
			return;
		}
		if (!perms.perms.includes(value)) {
			const updatedEntry = { ...perms, perms: [...perms.perms, value] };
			updMeta(this.handle, { [normalizedPath]: updatedEntry })
				.then(() => {
					this.perms[normalizedPath] = updatedEntry;
					callback?.(null);
				})
				.catch(error => callback?.(genError(error, normalizedPath)));
			return;
		}
		callback?.(null);
	}

	/**
	 * Opens a file and returns a file descriptor.
	 * @param path - The absolute or relative path to the file to open.
	 * @param flags - File system flags (e.g., 'r', 'w', 'a', 'r+', 'w+', 'a+').
	 * @param mode - Optional file mode (permissions). Defaults to 0o666.
	 * @param callback - Callback function called with the result. Receives an error (or null) and the file descriptor.
	 * @example
	 * tfs.fs.open("/documents/file.txt", "r", (err, fd) => {
	 *   if (err) throw err;
	 *   console.log("File opened with fd:", fd);
	 *   // Remember to close the file descriptor when done
	 *   tfs.fs.close(fd, (err) => {
	 *     if (err) throw err;
	 *   });
	 * });
	 */
	open(path: string, flags: string | number, mode?: number | ((err: Error | null, fd?: number) => void), callback?: (err: Error | null, fd?: number) => void) {
		if (typeof mode === "function") {
			callback = mode;
			mode = 0o666;
		}
		const normalizedPath = this.normalizePath(path);
		const flagsStr = typeof flags === "number" ? flags.toString() : flags;
		(async () => {
			try {
				const { parentPath, name: fileName } = this.splitParent(normalizedPath);
				let fileHandle: FileSystemFileHandle;
				const shouldCreate = flagsStr.includes("w") || flagsStr.includes("a") || flagsStr === "wx" || flagsStr === "ax";
				const shouldExist = flagsStr === "r" || flagsStr === "r+";
				if (shouldExist) {
					fileHandle = await this.getDirectoryHandleForPath(parentPath).then(dirHandle => dirHandle.getFileHandle(fileName as string, { create: false }));
				} else if (shouldCreate) {
					fileHandle = await this.getDirectoryHandleForPath(parentPath, true).then(dirHandle => dirHandle.getFileHandle(fileName as string, { create: true }));
				} else {
					fileHandle = await this.getDirectoryHandleForPath(parentPath).then(dirHandle => dirHandle.getFileHandle(fileName as string, { create: false }));
				}
				const fd = ++this.fdCounter;
				this.openFiles.set(fd, { handle: fileHandle, path: normalizedPath, flags: flagsStr });
				if (callback) callback(null, fd);
			} catch (error: any) {
				if (error.name === "NotFoundError") {
					if (callback) callback(createError("ENOENT", normalizedPath));
				} else {
					if (callback) callback(genError(error, normalizedPath));
				}
			}
		})();
	}

	/**
	 * Closes a file descriptor.
	 * @param fd - The file descriptor to close.
	 * @param callback - Optional callback function called when the operation completes. Receives an error if one occurs, or null on success.
	 * @example
	 * tfs.fs.close(fd, (err) => {
	 *   if (err) throw err;
	 *   console.log("File closed successfully!");
	 * });
	 */
	close(fd: number, callback?: (err: Error | null) => void) {
		if (!this.openFiles.has(fd)) {
			if (callback) callback(createError("EBADF", fd.toString()));
			return;
		}
		this.openFiles.delete(fd);
		if (callback) callback(null);
	}

	/**
	 * Writes data to a file descriptor.
	 * @param fd - The file descriptor to write to.
	 * @param buffer - The data to write. Can be a string, Buffer, TypedArray, or DataView.
	 * @param offset - The offset in the buffer where to start reading data. If buffer is a string, this is the position in the file.
	 * @param length - The number of bytes to write. If buffer is a string, this is the encoding.
	 * @param position - The position in the file where to write data. If null, data is written at the current position. If buffer is a string, this parameter is the callback.
	 * @param callback - Callback function called with the result. Receives an error (or null), bytes written, and the buffer/string written.
	 * @example
	 * const buffer = new TextEncoder().encode("Hello, World!");
	 * tfs.fs.write(fd, buffer, 0, buffer.length, null, (err, bytesWritten, buffer) => {
	 *   if (err) throw err;
	 *   console.log(`Wrote ${bytesWritten} bytes`);
	 * });
	 *
	 * // String variant
	 * tfs.fs.write(fd, "Hello, World!", null, "utf8", (err, bytesWritten, str) => {
	 *   if (err) throw err;
	 *   console.log(`Wrote ${bytesWritten} bytes`);
	 * });
	 */
	write(
		fd: number,
		buffer: string | ArrayBufferView | ArrayBuffer,
		offset?: number | null | ((err: Error | null, bytesWritten?: number, buffer?: any) => void),
		length?: number | string | null | ((err: Error | null, bytesWritten?: number, buffer?: any) => void),
		position?: number | string | null | ((err: Error | null, bytesWritten?: number, buffer?: any) => void),
		callback?: (err: Error | null, bytesWritten?: number, buffer?: any) => void,
	) {
		if (typeof buffer === "string") {
			const str = buffer;
			const pos = typeof offset === "number" ? offset : null;
			const encoding = typeof length === "string" ? length : "utf8";
			const cb = typeof position === "function" ? position : callback;
			(async () => {
				let filePath = fd.toString();
				try {
					const fileInfo = this.openFiles.get(fd);
					if (!fileInfo) {
						if (cb) cb(createError("EBADF", fd.toString()));
						return;
					}
					filePath = fileInfo.path;
					const file = await fileInfo.handle.getFile();
					const writable = await fileInfo.handle.createWritable({ keepExistingData: true });
					if (pos !== null) {
						await writable.seek(pos);
					}
					const data = TEXT_ENCODER.encode(str);
					await writable.write(data);
					await writable.close();
					if (cb) cb(null, data.length, str);
				} catch (error: any) {
					if (cb) cb(genError(error, filePath));
				}
			})();
			return;
		}
		const off = typeof offset === "number" ? offset : 0;
		const len = typeof length === "number" ? length : undefined;
		const pos = typeof position === "number" ? position : null;
		const cb = typeof position === "function" ? position : callback;
		(async () => {
			let filePath = fd.toString();
			try {
				const fileInfo = this.openFiles.get(fd);
				if (!fileInfo) {
					if (cb) cb(createError("EBADF", fd.toString()));
					return;
				}
				filePath = fileInfo.path;
				let data: Uint8Array;
				if (buffer instanceof ArrayBuffer) {
					data = new Uint8Array(buffer, off, len);
				} else if (ArrayBuffer.isView(buffer)) {
					const uint8Array = new Uint8Array(buffer.buffer, buffer.byteOffset + off, len !== undefined ? len : buffer.byteLength - off);
					data = uint8Array;
				} else {
					if (cb) cb(createError("EINVAL", fd.toString()));
					return;
				}
				const writable = await fileInfo.handle.createWritable({ keepExistingData: true });
				if (pos !== null) {
					await writable.seek(pos);
				}
				// @ts-expect-error
				await writable.write(data);
				await writable.close();
				if (cb) cb(null, data.length, buffer);
			} catch (error: any) {
				if (cb) cb(genError(error, filePath));
			}
		})();
	}

	/**
	 * Reads data from a file descriptor.
	 * @param fd - The file descriptor to read from.
	 * @param buffer - The buffer to write the data to.
	 * @param offset - The offset in the buffer where to start writing.
	 * @param length - The number of bytes to read.
	 * @param position - The position in the file where to start reading. If null, reads from the current position.
	 * @param callback - Callback function called with the result. Receives an error (or null), bytes read, and the buffer.
	 * @example
	 * const buffer = new Uint8Array(1024);
	 * tfs.fs.read(fd, buffer, 0, buffer.length, null, (err, bytesRead, buffer) => {
	 *   if (err) throw err;
	 *   console.log(`Read ${bytesRead} bytes`);
	 *   const text = new TextDecoder().decode(buffer.subarray(0, bytesRead));
	 *   console.log(text);
	 * });
	 */
	read(path: string, options?: { encoding?: "utf8" | "arraybuffer" | "blob" | "base64" | "buffer" | "binary" | null | string } | ((err: Error | null, data?: Uint8Array) => void), callback?: (err: Error | null, data?: Uint8Array) => void): Promise<Uint8Array> | void;
	read(fd: number, buffer: ArrayBufferView, offset: number, length: number, position: number | null, callback: (err: Error | null, bytesRead?: number, buffer?: ArrayBufferView) => void): void;
	read(fdOrPath: any, bufferOrOptions?: any, offset?: any, length?: any, position?: any, callback?: any): Promise<Uint8Array> | void {
		if (typeof fdOrPath !== "number") {
			const path = fdOrPath;
			let options: { encoding?: "utf8" | "arraybuffer" | "blob" | "base64" | "buffer" | "binary" | null | string } = { encoding: null };
			let cb: ((err: Error | null, data?: Uint8Array) => void) | undefined;
			if (typeof bufferOrOptions === "function") {
				cb = bufferOrOptions;
			} else {
				options = (bufferOrOptions || { encoding: null }) as { encoding?: "utf8" | "arraybuffer" | "blob" | "base64" | "buffer" | "binary" | null | string };
				if (typeof offset === "function") cb = offset as unknown as (err: Error | null, data?: Uint8Array) => void;
				if (typeof callback === "function") cb = callback as (err: Error | null, data?: Uint8Array) => void;
			}
			const doRead = async () => {
				const data = await this.promises.readFile(path, options || { encoding: null });
				if (data instanceof Uint8Array) return data;
				if (data instanceof ArrayBuffer) return new Uint8Array(data);
				if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
				if (typeof data === "string") return TEXT_ENCODER.encode(data);
				return new Uint8Array(0);
			};
			if (cb) {
				doRead()
					.then(result => cb && cb(null, result))
					.catch(err => cb && cb(genError(err, path)));
				return;
			}
			return doRead();
		}
		const fd = fdOrPath;
		const buffer = bufferOrOptions as ArrayBufferView;
		const cb = callback as (err: Error | null, bytesRead?: number, buffer?: ArrayBufferView) => void;
		const pos = position ?? null;
		(async () => {
			let filePath = fd.toString();
			try {
				const fileInfo = this.openFiles.get(fd);
				if (!fileInfo) {
					if (cb) cb(createError("EBADF", fd.toString()));
					return;
				}
				filePath = fileInfo.path;
				const file = await fileInfo.handle.getFile();
				const fileBuffer = await file.arrayBuffer();
				const startPos = pos !== null ? pos : 0;
				const endPos = Math.min(startPos + (length || 0), fileBuffer.byteLength);
				const bytesToRead = endPos - startPos;
				if (bytesToRead <= 0) {
					if (cb) cb(null, 0, buffer);
					return;
				}
				const sourceData = new Uint8Array(fileBuffer, startPos, bytesToRead);
				const targetData = new Uint8Array(buffer.buffer, buffer.byteOffset + (offset || 0), length || 0);
				targetData.set(sourceData.subarray(0, Math.min(bytesToRead, length || 0)));
				if (cb) cb(null, bytesToRead, buffer);
			} catch (error: any) {
				if (cb) cb(genError(error, filePath));
			}
		})();
	}

	/**
	 * Sets execute (x), access (a), or read (r) permission for the given path, similar to NodeFS's chmod.
	 * Adds "x" permission if not present.
	 * @param path - The path to set permissions for.
	 * @example
	 * const changed = tfs.fs.setxxr("/documents/file.txt");
	 * console.log("Permissions changed:", changed);
	 */
	setxxr(path: string, callback?: (changed: boolean) => void) {
		const normalizedPath = this.normalizePath(path);
		const perms = this.perms[normalizedPath];
		if (!perms || !Array.isArray(perms.perms)) return false;
		if (!perms.perms.includes("x")) {
			const updatedEntry = { ...perms, perms: [...perms.perms, "x"] };
			updMeta(this.handle, { [normalizedPath]: updatedEntry })
				.then(() => {
					this.perms[normalizedPath] = updatedEntry;
					callback?.(true);
				})
				.catch(error => {
					console.error("[TFS.metadata] failed to update execute permission", genError(error, normalizedPath));
					callback?.(false);
				});
		} else {
			if (callback) callback(false);
		}
	}

	promises = {
		/**
		 * Writes data to a file.
		 * @param file - The path to the file.
		 * @param content - The content to write to the file.
		 * @returns A promise that resolves when the file has been written.
		 * @example
		 * await tfs.fs.promises.writeFile("/documents/file.txt", "Hello, World!");
		 */
		writeFile: (file: string, content: string | ArrayBuffer | Blob, type?: "utf8" | "arraybuffer" | "blob" | "base64") => {
			return new Promise<void>((resolve, reject) => {
				this.writeFile(file, content, type, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
		/**
		 * Reads the contents of a file.
		 * @param file - The path to the file.
		 * @param type - The type of the file contents.
		 * @returns A promise that resolves with the contents of the file.
		 * @example
		 * const data = await tfs.fs.promises.readFile("/documents/file.txt", "utf8");
		 */
		readFile: (file: string, type?: "utf8" | "arraybuffer" | "blob" | "base64" | { encoding?: string | null } | null) => {
			return new Promise<any>((resolve, reject) => {
				let userCb: ((err: Error | null, data: any) => void) | undefined;
				let encoding: any = type;
				if (typeof type === "function") {
					userCb = type as any;
					encoding = undefined;
				}
				const internalCb = (err: Error | null, data: any) => {
					try {
						if (userCb) userCb(err, data);
					} catch (_) {}
					if (err) {
						reject(err);
					} else {
						resolve(data);
					}
				};
				if (typeof encoding === "undefined") {
					this.readFile(file, internalCb as any);
				} else {
					this.readFile(file, encoding as any, internalCb);
				}
			});
		},
		read: (file: string, type?: "utf8" | "arraybuffer" | "blob" | "base64" | { encoding?: string | null } | null) => {
			return this.read(file, (type || { encoding: null }) as { encoding?: string | null }) as Promise<Uint8Array>;
		},
		/**
		 * Creates a new directory.
		 * @param dir - The path to the directory to create.
		 * @returns A promise that resolves when the directory has been created.
		 * @example
		 * await tfs.fs.promises.mkdir("/documents/newFolder");
		 */
		mkdir: (dir: string) => {
			return new Promise<void>((resolve, reject) => {
				this.mkdir(dir, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
		/**
		 * Reads the contents of a directory.
		 * @param dir - The path to the directory to read.
		 * @returns A promise that resolves with an array of file names in the directory.
		 * @example
		 * const contents = await tfs.fs.promises.readdir("/documents");
		 */
		readdir: (dir: string, options?: { recursive?: boolean }) => {
			return new Promise<string[]>((resolve, reject) => {
				this.readdir(dir, options, (err, files) => {
					if (err) {
						reject(err);
					} else {
						resolve(files);
					}
				});
			});
		},
		/**
		 * Retrieves information about a file or directory.
		 * @param path - The absolute or relative path of the file or directory to retrieve information for.
		 * @returns A promise that resolves with an object containing the name, size, mime type of the file or just as directory, lastModified timestamp and also the methods: isSymbolicLink, isDirectory, isFile which return booleans.
		 * @example
		 * const stats = await tfs.fs.promises.stat("/documents/file.txt");
		 */
		stat: (path: string) => {
			return new Promise<FSStats | null>((resolve, reject) => {
				this.stat(path, (err, stats) => {
					if (err) {
						reject(err);
					} else {
						resolve(stats!);
					}
				});
			});
		},
		/**
		 * Retrieves information about a symlink or file/directory.
		 * @param path - The absolute or relative path of the symlink or file/directory to retrieve information for.
		 * @returns A promise that resolves with an object containing the name, size, mime type of the file or just as directory, lastModified timestamp and also the methods: isSymbolicLink, isDirectory, isFile which return booleans.
		 * @example
		 * const stats = await tfs.fs.promises.stat("/documents/file.txt");
		 */
		lstat: (path: string) => {
			return new Promise<FSStats | null>((resolve, reject) => {
				this.lstat(path, (err, stats) => {
					if (err) {
						reject(err);
					} else {
						resolve(stats!);
					}
				});
			});
		},
		/**
		 * Appends data to a file. If the file does not exist, it is created.
		 * @param path - The absolute or relative path to the file to append data to.
		 * @param data - The data to append to the file.
		 * @returns A promise that resolves when the data has been appended.
		 * @example
		 * await tfs.fs.promises.appendFile("/documents/file.txt", "Additional content");
		 */
		appendFile: (path: string, data: string | ArrayBuffer | ArrayBufferView) => {
			return new Promise<void>((resolve, reject) => {
				this.appendFile(path, data, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
		/**
		 * Deletes a file or symlink.
		 * @param path - The absolute or relative path of the file or symlink to delete.
		 * @returns A promise that resolves when the file or symlink has been deleted.
		 * @example
		 * await tfs.fs.promises.unlink("/documents/file.txt");
		 */
		unlink: (path: string) => {
			return new Promise<void>((resolve, reject) => {
				this.unlink(path, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
		/**
		 * Checks if a file or directory exists.
		 * @param path - The absolute or relative path of the file or directory to check.
		 * @returns A promise that resolves with a boolean indicating whether the file or directory exists.
		 * @example
		 * const exists = await tfs.fs.promises.exists("/documents/file.txt");
		 */
		exists: (path: string) => {
			return new Promise<boolean>(resolve => {
				this.exists(path, exists => {
					resolve(exists);
				});
			});
		},
		/**
		 * Checks if a file or directory is accessible.
		 * @param path - The absolute or relative path of the file or directory to check.
		 * @param mode - The access mode to check (e.g., fs.constants.R_OK, fs.constants.W_OK).
		 * @returns A promise that resolves with a boolean indicating whether the file or directory is accessible.
		 * @example
		 * const canRead = await tfs.fs.promises.access("/documents/file.txt", fs.constants.R_OK);
		 */
		access: (path: string, mode: number) => {
			return new Promise(resolve => {
				this.access(path, mode, exists => {
					resolve(exists);
				});
			});
		},
		/**
		 * Deletes an empty directory.
		 * @param path - The absolute or relative path of the directory to delete.
		 * @returns A promise that resolves when the directory has been deleted.
		 * @example
		 * await tfs.fs.promises.rmdir("/documents/oldFolder");
		 */
		rmdir: (path: string, options?: { recursive?: boolean }) => {
			return new Promise<void>((resolve, reject) => {
				this.rmdir(path, options, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
		/**
		 * Renames a file or directory.
		 * @param oldPath - The absolute or relative path of the file or directory to rename.
		 * @param newPath - The new absolute or relative path of the file or directory.
		 * @returns A promise that resolves when the file or directory has been renamed.
		 * @example
		 * await tfs.fs.promises.rename("/documents/oldFile.txt", "/documents/newFile.txt");
		 */
		rename: (oldPath: string, newPath: string) => {
			return new Promise<void>((resolve, reject) => {
				this.rename(oldPath, newPath, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
		/**
		 * Copies a file.
		 * @param oldPath - The absolute or relative path of the file to copy.
		 * @param newPath - The new absolute or relative path of the copied file.
		 * @returns A promise that resolves when the file has been copied.
		 * @example
		 * await tfs.fs.promises.copyFile("/documents/oldFile.txt", "/documents/newFile.txt");
		 */
		copyFile: (oldPath: string, newPath: string) => {
			return new Promise<void>((resolve, reject) => {
				this.copyFile(oldPath, newPath, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
		/**
		 * Creates a symbolic link.
		 * @param target - The target path the symlink points to.
		 * @param path - The absolute or relative path where the symlink should be created.
		 * @param type - (Optional) The type of the symlink: "file", "dir", or "junction". Defaults to "file".
		 * @returns A promise that resolves when the symlink has been created.
		 * @example
		 * await tfs.fs.promises.symlink("/documents/target.txt", "/documents/symlink.txt", "file");
		 */
		symlink: (target: string, path: string, type?: "file" | "dir" | "junction") => {
			return new Promise<void>((resolve, reject) => {
				this.symlink(target, path, type, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
		/**
		 * Reads the target of a symbolic link.
		 * @param path - The absolute or relative path of the symlink to read.
		 * @returns A promise that resolves with the target path of the symlink.
		 * @example
		 * const target = await tfs.fs.promises.readlink("/documents/symlink.lnk");
		 */
		readlink: (path: string) => {
			return new Promise<string>((resolve, reject) => {
				this.readlink(path, (err, target) => {
					if (err) {
						reject(err);
					} else {
						resolve(target!);
					}
				});
			});
		},
		/**
		 * Creates a hard link.
		 * @param existingPath - The path to the existing file.
		 * @param newPath - The path where the hard link should be created.
		 * @returns A promise that resolves when the hard link has been created.
		 * @example
		 * await tfs.fs.promises.link("/documents/file.txt", "/documents/file-link.txt");
		 */
		link: (existingPath: string, newPath: string) => {
			return new Promise<void>((resolve, reject) => {
				this.link(existingPath, newPath, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
		/**
		 * Copies a file or directory.
		 * @param oldPath - The absolute or relative path of the file or directory to copy.
		 * @param newPath - The absolute or relative path where the file or directory should be copied to.
		 * @returns A promise that resolves when the file or directory has been copied.
		 * @example
		 * await tfs.fs.promises.cp("/documents/sourceFolder", "/documents/destinationFolder");
		 */
		cp: (oldPath: string, newPath: string) => {
			return new Promise<void>((resolve, reject) => {
				this.cp(oldPath, newPath, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
		/**
		 * Changes the ownership of a file or directory.
		 * @param path - The path to the file or directory.
		 * @param uid - The new user ID.
		 * @param gid - The new group ID.
		 * @returns A promise that resolves when the ownership has been changed.
		 * @example
		 * await tfs.fs.promises.chown("/documents/file.txt", 1000, 1000);
		 */
		chown: (path: string, uid: number, gid: number) => {
			return new Promise<void>((resolve, reject) => {
				this.chown(path, uid, gid, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
		/**
		 * Changes the permissions of a file or directory.
		 * @param path - The path to the file or directory.
		 * @param mode - The new permissions mode.
		 * @returns A promise that resolves when the permissions have been changed.
		 * @example
		 * await tfs.fs.promises.chmod("/documents/file.txt", 0o644);
		 */
		chmod: (path: string, mode: number) => {
			return new Promise<void>((resolve, reject) => {
				this.chmod(path, mode, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
		/**
		 * Gets an extended attribute for the given path.
		 * @param path - The path to get the attribute for.
		 * @returns A promise that resolves with the attribute value, or null if not found.
		 * @example
		 * const value = await tfs.fs.promises.getxattr("/documents/file.txt");
		 */
		getxattr: (path: string) => {
			return new Promise<boolean>(resolve => {
				this.getxattr(path, canAccess => {
					resolve(canAccess);
				});
			});
		},
		/**
		 * Sets an extended attribute for the given path.
		 * @param path - The path to set the attribute for.
		 * @param value - The value of the attribute.
		 * @param callback - Optional callback function called when the operation completes. Receives an error if one occurs, or null on success.
		 * @example
		 * await tfs.fs.promises.setxattr("/documents/file.txt", "user.comment");
		 */
		setxattr: (path: string, value: string) => {
			return new Promise<void>((resolve, reject) => {
				this.setxattr(path, value, err => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
	};
}
