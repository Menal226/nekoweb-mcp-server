import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { nekoweb } from "../api.js";
import { CHARACTER_LIMIT, MAX_INLINE_IMAGE_BYTES, MAX_RECURSIVE_FOLDER_REQUESTS } from "../constants.js";
import { joinSitePath, normalizeEntryPath, normalizeSitePath } from "../paths.js";
import { formatBytes, OVERWRITES, ownerField, pathField, READ_ONLY, responseFormatField, text, WRITES } from "./common.js";

const IMAGE_EXTENSIONS: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    ico: "image/x-icon",
    bmp: "image/bmp"
};

export function decodeUtf8(bytes: Uint8Array): string | undefined {
    if (bytes.includes(0)) return undefined;
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        return undefined;
    }
}

export function imageType(pathname: string, contentType: string): string | undefined {
    const header = contentType.split(";")[0].trim().toLowerCase();
    if (header.startsWith("image/")) return header;
    return IMAGE_EXTENSIONS[pathname.slice(pathname.lastIndexOf(".") + 1).toLowerCase()];
}

export function registerFileTools(server: McpServer): void {
    server.registerTool(
        "nekoweb_list_folder",
        {
            title: "List folder",
            description: `List the files and folders inside a folder of your Nekoweb site, with file sizes, sorted by path.

Set recursive=true to walk subfolders too (up to max_depth levels; each subfolder costs one API request against the rate limit, capped at ${MAX_RECURSIVE_FOLDER_REQUESTS} per call). Results are paginated with limit/offset.

Examples:
  - "What's on my site?" -> { path: "/" }
  - "Find every image on my site" -> { path: "/mysite.nekoweb.org/assets", recursive: true }`,
            inputSchema: z.strictObject({
                path: pathField("/mysite.nekoweb.org/blog").default("/"),
                recursive: z.boolean().default(false).describe("Also list the contents of subfolders"),
                max_depth: z.number().int().min(1).max(10).default(3).describe("How many folder levels to descend when recursive=true"),
                limit: z.number().int().min(1).max(500).default(100).describe("Maximum number of entries to return"),
                offset: z.number().int().min(0).default(0).describe("Number of entries to skip, for pagination"),
                owner: ownerField,
                response_format: responseFormatField
            }),
            annotations: READ_ONLY
        },
        async ({ path, recursive, max_depth, limit, offset, owner, response_format }, ctx) => {
            const root = normalizeSitePath(path);
            const entries: { name: string; path: string; type: "file" | "directory"; size: number; modified: string }[] = [];
            const queue = [{ folder: root, depth: 1 }];
            let requests = 0;
            let truncated = false;

            for (let next = queue.shift(); next; next = queue.shift()) {
                if (++requests > MAX_RECURSIVE_FOLDER_REQUESTS) {
                    truncated = true;
                    break;
                }
                for (const child of await nekoweb.listFolder(next.folder, owner, ctx.mcpReq.signal)) {
                    const childPath = joinSitePath(next.folder, child.name);
                    const modified = new Date(child.modified).toISOString();
                    entries.push({ name: child.name, path: childPath, type: child.type, size: child.size, modified });
                    const isFolder = child.type === "directory";
                    if (recursive && isFolder && next.depth < max_depth) queue.push({ folder: childPath, depth: next.depth + 1 });
                }
            }
            entries.sort((a, b) => a.path.localeCompare(b.path));

            const render = (count: number) => {
                const page = entries.slice(offset, offset + count);
                const nextOffset = offset + page.length;
                const hasMore = entries.length > nextOffset;
                const data = {
                    path: root,
                    total: entries.length,
                    offset,
                    entries: page,
                    has_more: hasMore,
                    ...(hasMore && { next_offset: nextOffset }),
                    ...(truncated && { walk_truncated: true })
                };
                if (response_format === "json") return { data, text: JSON.stringify(data, null, 2) };
                const lines = [`# ${root}`, `Showing ${page.length} of ${entries.length} entries.`, ""];
                for (const entry of page) {
                    const label = recursive ? entry.path : entry.name;
                    lines.push(entry.type === "directory" ? `- 📁 ${label}/` : `- ${label} (${formatBytes(entry.size)})`);
                }
                if (hasMore) lines.push("", `More entries: call again with offset=${nextOffset}.`);
                if (truncated)
                    lines.push("", `Stopped after ${MAX_RECURSIVE_FOLDER_REQUESTS} folder requests; list deeper folders separately.`);
                return { data, text: lines.join("\n") };
            };

            // Stay under the character limit by returning fewer entries.
            let count = limit;
            let result = render(count);
            while (count > 1 && result.text.length > CHARACTER_LIMIT) result = render((count = Math.ceil(count / 2)));

            if (response_format === "json") return { content: [{ type: "text", text: result.text }], structuredContent: result.data };
            return text(entries.length === 0 ? `${root} is empty.` : result.text);
        }
    );

    server.registerTool(
        "nekoweb_read_file",
        {
            title: "Read file",
            description: `Read the raw source of a file on your Nekoweb site (SSI directives in .html files are returned as written, not rendered).

Text files are returned as text, paginated by character offset. Images up to ${formatBytes(MAX_INLINE_IMAGE_BYTES)} are returned as images. Other binaries return only their size.

Examples:
  - "Show me my homepage HTML" -> { path: "/mysite.nekoweb.org/index.html" }
  - "Read the rest of the stylesheet" -> { path: "/mysite.nekoweb.org/style.css", offset: 20000 }`,
            inputSchema: z.strictObject({
                path: pathField("/mysite.nekoweb.org/index.html"),
                offset: z
                    .number()
                    .int()
                    .min(0)
                    .default(0)
                    .describe("Character offset to start reading from, for files longer than max_chars"),
                max_chars: z.number().int().min(100).max(CHARACTER_LIMIT).default(20_000).describe("Maximum characters of text to return"),
                owner: ownerField
            }),
            annotations: READ_ONLY
        },
        async ({ path, offset, max_chars, owner }, ctx) => {
            const pathname = normalizeEntryPath(path);
            const { contentType, bytes } = await nekoweb.readFile(pathname, owner, ctx.mcpReq.signal);
            const size = formatBytes(bytes.byteLength);

            const content = decodeUtf8(bytes);
            if (content !== undefined) {
                if (offset > 0 && offset >= content.length) {
                    return text(`offset ${offset} is past the end of ${pathname} (${content.length} characters).`);
                }
                const end = Math.min(offset + max_chars, content.length);
                const header = [`${pathname} — ${size}, ${content.length} characters`];
                if (end < content.length || offset > 0) header.push(`Showing characters ${offset}–${end}.`);
                if (end < content.length) header.push(`More content: call again with offset=${end}.`);
                return {
                    content: [
                        { type: "text", text: header.join("\n") },
                        { type: "text", text: content.slice(offset, end) }
                    ]
                };
            }

            const mimeType = imageType(pathname, contentType);
            if (mimeType && bytes.byteLength <= MAX_INLINE_IMAGE_BYTES) {
                return {
                    content: [
                        { type: "text", text: `${pathname} — ${mimeType}, ${size}` },
                        { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType }
                    ]
                };
            }
            return text(`${pathname} is a binary file (${size}); its contents can't be shown as text.`);
        }
    );

    server.registerTool(
        "nekoweb_create_folder",
        {
            title: "Create folder",
            description: `Create a new folder on your Nekoweb site. Fails if something already exists at that path.

Files don't need this: nekoweb_write_file creates missing parent folders.

Example: "Make a blog folder" -> { path: "/mysite.nekoweb.org/blog" }`,
            inputSchema: z.strictObject({ path: pathField("/mysite.nekoweb.org/blog"), owner: ownerField }),
            annotations: WRITES
        },
        async ({ path, owner }, ctx) => {
            const pathname = normalizeEntryPath(path);
            await nekoweb.createFolder(pathname, owner, ctx.mcpReq.signal);
            return text(`Created folder ${pathname}`);
        }
    );

    server.registerTool(
        "nekoweb_write_file",
        {
            title: "Write text file",
            description: `Write text content to a file on your Nekoweb site, creating it or replacing its entire content. Missing parent folders are created.

Always send the complete new file content; there is no partial update. Set overwrite=false to only create a new file, failing if one exists. For binary or local files, use nekoweb_upload_file.

Examples:
  - "Change my homepage title" -> read it with nekoweb_read_file, then { path: "/mysite.nekoweb.org/index.html", content: "<full new html>" }
  - "Add a stylesheet" -> { path: "/mysite.nekoweb.org/css/style.css", content: "body { ... }" }
  - "Create an empty robots.txt, but don't replace one" -> { path: "/mysite.nekoweb.org/robots.txt", content: "", overwrite: false }`,
            inputSchema: z.strictObject({
                path: pathField("/mysite.nekoweb.org/index.html"),
                content: z.string().max(50_000_000).describe("The complete new content of the file (UTF-8 text)"),
                overwrite: z.boolean().default(true).describe("Replace the file if it exists (default). false fails instead."),
                owner: ownerField
            }),
            annotations: OVERWRITES
        },
        async ({ path, content, overwrite, owner }, ctx) => {
            const pathname = normalizeEntryPath(path);
            const blob = new Blob([content]);
            await nekoweb.writeFile(pathname, blob, overwrite, owner, ctx.mcpReq.signal);
            return text(`Wrote ${formatBytes(blob.size)} to ${pathname}`);
        }
    );

    server.registerTool(
        "nekoweb_delete",
        {
            title: "Delete file or folder",
            description: `Permanently delete a file or a folder (including everything inside it) from your Nekoweb site. This cannot be undone.

Example: "Remove the old drafts folder" -> { path: "/mysite.nekoweb.org/drafts" }`,
            inputSchema: z.strictObject({ path: pathField("/mysite.nekoweb.org/old-page.html"), owner: ownerField }),
            annotations: OVERWRITES
        },
        async ({ path, owner }, ctx) => {
            const pathname = normalizeEntryPath(path);
            await nekoweb.delete(pathname, owner, ctx.mcpReq.signal);
            return text(`Deleted ${pathname}`);
        }
    );

    server.registerTool(
        "nekoweb_move",
        {
            title: "Rename or move",
            description: `Rename or move a file or folder on your Nekoweb site. Both are full paths from your file root; the destination's parent folder must exist. Fails if the destination exists, unless overwrite=true.

Examples:
  - "Rename about.html to about-me.html" -> { from: "/mysite.nekoweb.org/about.html", to: "/mysite.nekoweb.org/about-me.html" }
  - "Move logo.png into the images folder" -> { from: "/mysite.nekoweb.org/logo.png", to: "/mysite.nekoweb.org/images/logo.png" }`,
            inputSchema: z.strictObject({
                from: pathField("/mysite.nekoweb.org/about.html").describe("Current path of the file or folder"),
                to: pathField("/mysite.nekoweb.org/pages/about.html").describe("New path of the file or folder"),
                overwrite: z.boolean().default(false).describe("Replace whatever is at the destination"),
                owner: ownerField
            }),
            annotations: { ...OVERWRITES, idempotentHint: false }
        },
        async ({ from, to, overwrite, owner }, ctx) => {
            const source = normalizeEntryPath(from);
            const target = normalizeEntryPath(to);
            await nekoweb.move(source, target, overwrite, owner, ctx.mcpReq.signal);
            return text(`Moved ${source} → ${target}`);
        }
    );

    server.registerTool(
        "nekoweb_copy",
        {
            title: "Copy",
            description: `Copy a file or folder (with everything inside it) on your Nekoweb site. Both are full paths from your file root. Fails if the destination exists, unless overwrite=true.

Examples:
  - "Make a backup of my homepage" -> { from: "/mysite.nekoweb.org/index.html", to: "/mysite.nekoweb.org/index.backup.html" }
  - "Start a new post from the template" -> { from: "/mysite.nekoweb.org/blog/template.html", to: "/mysite.nekoweb.org/blog/new-post.html" }`,
            inputSchema: z.strictObject({
                from: pathField("/mysite.nekoweb.org/index.html").describe("Path of the file or folder to copy"),
                to: pathField("/mysite.nekoweb.org/index.backup.html").describe("Path of the new copy"),
                overwrite: z.boolean().default(false).describe("Replace whatever is at the destination"),
                owner: ownerField
            }),
            annotations: { ...OVERWRITES, idempotentHint: false }
        },
        async ({ from, to, overwrite, owner }, ctx) => {
            const source = normalizeEntryPath(from);
            const target = normalizeEntryPath(to);
            await nekoweb.copy(source, target, overwrite, owner, ctx.mcpReq.signal);
            return text(`Copied ${source} → ${target}`);
        }
    );
}
