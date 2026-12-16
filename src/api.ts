import * as z from "zod/v4";
import {
    API_BASE_URL,
    API_KEY,
    BIG_UPLOAD_CHUNK_BYTES,
    MAX_READ_BYTES,
    REQUEST_TIMEOUT_MS,
    SERVER_NAME,
    SERVER_VERSION,
    SESSION_TOKEN,
    SITE_BASE_URL,
    UPLOAD_TIMEOUT_MS
} from "./constants.js";

const KEY_HINT = "Generate a key at https://nekoweb.org/api while logged in and set it as NEKOWEB_API_KEY.";
const SESSION_HINT =
    'Ask the user to copy the "token" cookie for nekoweb.org from a browser where they are logged in, set it as NEKOWEB_SESSION_TOKEN in this server\'s MCP config, and restart their MCP client. They should not paste the token into the chat.';

export class NekowebError extends Error {}

// Keyed by the "code" field of the API's error responses.
const ERROR_HINTS: Record<string, string> = {
    unauthorized: `The API key was rejected. ${KEY_HINT}`,
    token_required: `This needs an API key. ${KEY_HINT}`,
    email_not_verified: "Nekoweb only allows this once the account's email address is verified on nekoweb.org.",
    no_access:
        "The API key's account can't edit this site or folder. For a site someone gave you access to, 'owner' must be that account's username.",
    protected: "Nekoweb doesn't allow changing this path.",
    not_found: `Use nekoweb_list_folder to check which files exist; a site's files are usually inside a folder named after it, e.g. "/mysite.nekoweb.org/index.html".`,
    site_not_found: "nekoweb_list_sites lists your sites.",
    upload_not_found: "The chunked upload expired or was cancelled; start the upload again.",
    invalid_path: `Use an absolute path from the file root, e.g. "/mysite.nekoweb.org/index.html".`,
    exists: "Something already exists at that path. nekoweb_write_file, nekoweb_move and nekoweb_copy replace it when passed overwrite=true.",
    drafts_off: "Drafts are turned off for this site, so changes go live immediately.",
    quota: "The account's storage is full; nekoweb_get_limits shows the usage. Delete files to make room.",
    too_many_files: "The account has reached its file count limit; nekoweb_get_limits shows the usage. Delete files to make room.",
    too_big: "Nekoweb accepts at most 100MB per request; nekoweb_upload_file sends bigger files in chunks.",
    maintenance: "Nekoweb is under maintenance; try again later."
};

export function httpErrorMessage(status: number, body: string, reset?: string | null): string {
    const { message, code } = parseError(body);
    // Some API messages end with a period and some don't.
    const detail = message.slice(0, 500).replace(/\.$/, "");
    const prefix = `Nekoweb API error (HTTP ${status})${detail ? `: ${detail}` : ""}.`;
    if (status === 429) {
        return `${prefix} Rate limit exceeded.${reset ? ` The limit resets at ${describeReset(reset)}.` : ""} Wait before retrying; nekoweb_get_limits shows the remaining quota.`;
    }
    const hint = code ? ERROR_HINTS[code] : undefined;
    if (hint) return `${prefix} ${hint}`;
    if (status >= 500) return `${prefix} Nekoweb is having trouble; try again in a moment.`;
    return prefix;
}

// nekoweb.org's own pages answer with HTML pages or plain text instead of JSON.
export function sitePageError(status: number, body: string, domain: string, reset?: string | null, ownSite = true): string {
    if ((status >= 300 && status < 400) || /Security error|Not logged in/i.test(body)) {
        return `Nekoweb rejected the session (HTTP ${status}), which means the session token is invalid or expired, for example because the user logged out. ${SESSION_HINT}`;
    }
    if (status === 429) {
        return `Rate limit exceeded (HTTP 429).${reset ? ` The limit resets at ${describeReset(reset)}.` : ""} Wait before retrying.`;
    }
    if (/Site not found/i.test(body)) {
        return ownSite
            ? `Site not found: ${domain} isn't a site on the logged-in account. nekoweb_list_sites lists your sites.`
            : `Site not found: there is no Nekoweb site at ${domain}.`;
    }
    const message = body.includes("<") ? body.match(/<p>\s*([^<]+?)\s*<\/p>/)?.[1] : parseError(body).message.slice(0, 300);
    if (message && status < 500) return `Nekoweb refused the request (HTTP ${status}): ${message}`;
    return `Nekoweb returned HTTP ${status} for ${domain}. Try again in a moment.`;
}

function parseError(body: string): { message: string; code?: string } {
    try {
        const parsed = JSON.parse(body) as { error?: unknown; code?: unknown } | null;
        if (typeof parsed?.error === "string") {
            return { message: parsed.error, code: typeof parsed.code === "string" ? parsed.code : undefined };
        }
    } catch {}
    return { message: body.trim() };
}

// Reset values are epoch milliseconds, epoch seconds, or seconds until the reset.
export function describeReset(reset: string | number): string {
    const n = Number(reset);
    if (!Number.isFinite(n) || n < 0) return "not started";
    if (n > 1e12) return new Date(n).toISOString();
    if (n > 1e9) return new Date(n * 1000).toISOString();
    return `${Math.ceil(n)} seconds from now`;
}

const INJECTED_LINK =
    /<a href="https?:\/\/[^"/]+\/cdn-cgi\/content\?id=[^"]*" aria-hidden="true" rel="nofollow noopener" style="display: none !important; visibility: hidden !important"><\/a>/g;

export function stripInjectedLinks(bytes: Uint8Array): Uint8Array {
    const text = Buffer.from(bytes).toString("latin1");
    const cleaned = text.replace(INJECTED_LINK, "");
    return cleaned.length === text.length ? bytes : new Uint8Array(Buffer.from(cleaned, "latin1"));
}

// Only GET /sites includes id, folder and main.
const SiteInfoSchema = z.object({
    id: z.number().optional(),
    main: z.boolean().optional(),
    domain: z.string(),
    folder: z.string().optional(),
    title: z.string().nullish(),
    updates: z.number().nullish(),
    followers: z.number().nullish(),
    views: z.number().nullish(),
    createdAt: z.number().nullish(),
    updatedAt: z.number().nullish()
});
export type SiteInfo = z.infer<typeof SiteInfoSchema>;

const AccountSchema = z.object({
    id: z.number(),
    username: z.string(),
    email: z.string().nullish(),
    createdAt: z.number().nullish(),
    updatedAt: z.number().nullish(),
    premium: z.boolean(),
    premiumTier: z.number()
});
export type Account = z.infer<typeof AccountSchema>;

const FolderEntrySchema = z.object({
    name: z.string(),
    type: z.enum(["file", "directory"]),
    size: z.number(),
    modified: z.number()
});
export type FolderEntry = z.infer<typeof FolderEntrySchema>;

const RateLimitSchema = z.object({ limit: z.number(), remaining: z.number(), reset: z.number() });
const LimitsSchema = z.object({
    general: RateLimitSchema,
    bigUploads: RateLimitSchema,
    zip: RateLimitSchema,
    storage: z.object({ used: z.number(), max: z.number(), files: z.number(), maxFiles: z.number() })
});
export type Limits = z.infer<typeof LimitsSchema>;

const DraftsSchema = z.object({
    enabled: z.boolean(),
    changes: z.array(z.object({ path: z.string(), status: z.enum(["added", "modified", "deleted"]), type: z.enum(["file", "directory"]) }))
});
export type Drafts = z.infer<typeof DraftsSchema>;

const PathResultSchema = z.object({ path: z.string() });

interface RequestOptions {
    method?: "GET" | "POST" | "PUT" | "DELETE";
    query?: Record<string, string | undefined>;
    // Sent as raw bytes, or as multipart when it is FormData.
    body?: string | Blob | FormData;
    json?: Record<string, unknown>;
    signal?: AbortSignal;
    timeoutMs?: number;
    auth?: boolean;
}

class NekowebClient {
    constructor(
        private readonly apiKey: string | undefined,
        private readonly sessionToken: string | undefined
    ) {}

    private async send(url: URL, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
        const timeout = AbortSignal.timeout(timeoutMs);
        try {
            // Don't follow redirects: bad credentials would otherwise come back as the login page with status 200.
            return await fetch(url, {
                ...init,
                headers: { "User-Agent": `${SERVER_NAME}/${SERVER_VERSION}`, ...(init.headers as Record<string, string>) },
                redirect: "manual",
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout
            });
        } catch (error) {
            if (timeout.aborted) throw new NekowebError(`Nekoweb did not respond within ${timeoutMs / 1000} seconds. Try again later.`);
            if (signal?.aborted) throw error;
            throw new NekowebError(`Could not reach Nekoweb: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private async request(path: string, opts: RequestOptions = {}): Promise<Response> {
        const { method = "GET", query, json, signal, timeoutMs = REQUEST_TIMEOUT_MS, auth = true } = opts;
        if (auth && !this.apiKey) throw new NekowebError(`No Nekoweb API key configured. ${KEY_HINT}`);

        const url = new URL(API_BASE_URL + path);
        for (const [key, value] of Object.entries(query ?? {})) {
            if (value !== undefined) url.searchParams.set(key, value);
        }
        const headers: Record<string, string> = {};
        if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
        let body = opts.body;
        if (json) {
            body = JSON.stringify(json);
            headers["Content-Type"] = "application/json";
        } else if (body !== undefined && !(body instanceof FormData)) {
            headers["Content-Type"] = "application/octet-stream";
        }
        const response = await this.send(url, { method, headers, body }, timeoutMs, signal);
        if (!response.ok) {
            const text = await response.text().catch(() => "");
            throw new NekowebError(httpErrorMessage(response.status, text, response.headers.get("ratelimit-reset")));
        }
        return response;
    }

    // Successful responses look like { "success": true, "data": ... }.
    private async data<T>(schema: z.ZodType<T>, path: string, opts?: RequestOptions): Promise<T> {
        const text = await (await this.request(path, opts)).text();
        try {
            return z.object({ success: z.literal(true), data: schema }).parse(JSON.parse(text)).data;
        } catch {
            throw new NekowebError(`Nekoweb returned an unexpected response for ${path}: ${text.slice(0, 300)}`);
        }
    }

    // nekoweb.org's own pages and forms, as opposed to the API, need the login session token.
    // 'ownSite' is the user's site whose settings are read or changed; 'about' names the page in errors otherwise.
    private async sitePage(
        url: URL,
        { ownSite, about, init = {}, signal }: { ownSite?: string; about?: string; init?: RequestInit; signal?: AbortSignal }
    ): Promise<Response> {
        if (!this.sessionToken) throw new NekowebError(`No Nekoweb session token configured. ${SESSION_HINT}`);
        const headers = {
            Cookie: `token=${this.sessionToken}`,
            Origin: SITE_BASE_URL,
            Referer: ownSite ? `${SITE_BASE_URL}/settings/${encodeURIComponent(ownSite)}` : SITE_BASE_URL + url.pathname
        };
        const response = await this.send(url, { ...init, headers }, REQUEST_TIMEOUT_MS, signal);
        // A successful form submission redirects back to the settings page.
        const backToSettings = init.method === "POST" && response.headers.get("location")?.includes("/settings/");
        if (response.ok || backToSettings) return response;
        const body = await response.text().catch(() => "");
        const name = ownSite ?? about ?? decodeURIComponent(url.pathname);
        throw new NekowebError(sitePageError(response.status, body, name, response.headers.get("ratelimit-reset"), ownSite !== undefined));
    }

    async getSettingsPage(domain: string, page?: string, signal?: AbortSignal): Promise<string> {
        const url = new URL(`${SITE_BASE_URL}/settings/${encodeURIComponent(domain)}`);
        if (page) url.searchParams.set("page", page);
        return (await this.sitePage(url, { ownSite: domain, signal })).text();
    }

    async getStatsPage(domain: string, time: "month" | "year" | "all", signal?: AbortSignal): Promise<string> {
        const url = new URL(`${SITE_BASE_URL}/settings/${encodeURIComponent(domain)}/stats`);
        url.searchParams.set("time", time);
        return (await this.sitePage(url, { ownSite: domain, signal })).text();
    }

    // Sort is "followdate", "lastupd" or "follows".
    async getFollowersPage(domain: string, page: number, sort: string, signal?: AbortSignal): Promise<string> {
        const url = new URL(`${SITE_BASE_URL}/followers/${encodeURIComponent(domain)}`);
        url.searchParams.set("page", String(page));
        url.searchParams.set("sort", sort);
        return (await this.sitePage(url, { ownSite: domain, signal })).text();
    }

    async getSessionPage(path: string, query: Record<string, string>, signal?: AbortSignal): Promise<string> {
        const url = new URL(SITE_BASE_URL + path);
        for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
        return (await this.sitePage(url, { signal })).text();
    }

    // Explore is public, but only shows which sites you follow when logged in.
    async getExplorePage(query: Record<string, string>, signal?: AbortSignal): Promise<{ html: string; loggedIn: boolean }> {
        if (this.sessionToken) return { html: await this.getSessionPage("/explore", query, signal), loggedIn: true };
        return { html: await this.getPublicPage(`/explore?${new URLSearchParams(query)}`, signal), loggedIn: false };
    }

    async getPublicPage(path: string, signal?: AbortSignal): Promise<string> {
        const response = await this.send(new URL(SITE_BASE_URL + path), {}, REQUEST_TIMEOUT_MS, signal);
        if (!response.ok) {
            await response.body?.cancel();
            throw new NekowebError(`Nekoweb returned HTTP ${response.status} for ${path}. Try again in a moment.`);
        }
        return response.text();
    }

    // The page behind the "Follow on Nekoweb" button. It only asks for confirmation, so loading it changes nothing.
    async getFollowPage(domain: string, signal?: AbortSignal): Promise<string> {
        const url = new URL(`${SITE_BASE_URL}/follow/${encodeURIComponent(domain)}`);
        return (await this.sitePage(url, { about: domain, signal })).text();
    }

    // Returns whether the site is followed afterwards.
    async toggleFollow(domain: string, signal?: AbortSignal): Promise<boolean> {
        const url = new URL(`${SITE_BASE_URL}/api/${encodeURIComponent(domain)}/toggle_follow`);
        const body = await (await this.sitePage(url, { about: domain, signal })).text();
        try {
            const result = JSON.parse(body) as { followed?: unknown };
            if (typeof result.followed === "boolean") return result.followed;
        } catch {}
        throw new NekowebError(`Nekoweb returned an unexpected response when toggling the follow for ${domain}: ${body.slice(0, 300)}`);
    }

    async submitSettingsForm(domain: string, action: string, fields: Record<string, string>, signal?: AbortSignal): Promise<void> {
        const init = { method: "POST", body: new URLSearchParams(fields) };
        const response = await this.sitePage(new URL(SITE_BASE_URL + action), { ownSite: domain, init, signal });
        await response.body?.cancel();
    }

    getAccount(signal?: AbortSignal): Promise<Account> {
        return this.data(AccountSchema, "/account", { signal });
    }

    listSites(signal?: AbortSignal): Promise<SiteInfo[]> {
        return this.data(z.array(SiteInfoSchema), "/sites", { signal });
    }

    async getMainSite(signal?: AbortSignal): Promise<SiteInfo> {
        const sites = await this.listSites(signal);
        const main = sites.find(site => site.main);
        if (!main) throw new NekowebError("This account has no main site; pass 'site' with one of the domains from nekoweb_list_sites.");
        return main;
    }

    getSite(domain: string, signal?: AbortSignal): Promise<SiteInfo> {
        return this.data(SiteInfoSchema, `/sites/${encodeURIComponent(domain)}`, { signal, auth: false });
    }

    getLimits(signal?: AbortSignal): Promise<Limits> {
        return this.data(LimitsSchema, "/limits", { signal });
    }

    // 'owner' is the username of another account whose files the key's account may edit.
    listFolder(path: string, owner?: string, signal?: AbortSignal): Promise<FolderEntry[]> {
        return this.data(z.array(FolderEntrySchema), "/files", { query: { path, site: owner }, signal });
    }

    // The content comes back raw, not wrapped in { success, data }.
    async readFile(path: string, owner?: string, signal?: AbortSignal): Promise<{ contentType: string; bytes: Uint8Array }> {
        const response = await this.request("/files/content", { query: { path, site: owner }, signal, timeoutMs: UPLOAD_TIMEOUT_MS });
        const tooBig = (size: number) => new NekowebError(`${path} is ${size} bytes, over the ${MAX_READ_BYTES} byte read limit.`);
        const length = Number(response.headers.get("content-length") ?? 0);
        if (length > MAX_READ_BYTES) {
            await response.body?.cancel();
            throw tooBig(length);
        }
        const contentType = response.headers.get("content-type") ?? "";
        let bytes: Uint8Array = new Uint8Array(await response.arrayBuffer());
        if (/html/i.test(contentType)) bytes = stripInjectedLinks(bytes);
        if (bytes.byteLength > MAX_READ_BYTES) throw tooBig(bytes.byteLength);
        return { contentType, bytes };
    }

    // Creates missing parent folders. With overwrite=false, fails if the file exists.
    async writeFile(path: string, content: string | Blob, overwrite: boolean, owner?: string, signal?: AbortSignal): Promise<void> {
        const query = { path, overwrite: String(overwrite), site: owner };
        await this.data(PathResultSchema, "/files/content", { method: "PUT", query, body: content, signal, timeoutMs: UPLOAD_TIMEOUT_MS });
    }

    async createFolder(path: string, owner?: string, signal?: AbortSignal): Promise<void> {
        await this.data(PathResultSchema, "/files/folder", { method: "POST", json: { path, site: owner }, signal });
    }

    async delete(path: string, owner?: string, signal?: AbortSignal): Promise<void> {
        await this.data(z.null(), "/files", { method: "DELETE", query: { path, site: owner }, signal });
    }

    async move(from: string, to: string, overwrite: boolean, owner?: string, signal?: AbortSignal): Promise<void> {
        await this.data(PathResultSchema, "/files/move", { method: "POST", json: { from, to, overwrite, site: owner }, signal });
    }

    async copy(from: string, to: string, overwrite: boolean, owner?: string, signal?: AbortSignal): Promise<void> {
        const opts: RequestOptions = { method: "POST", json: { from, to, overwrite, site: owner }, signal, timeoutMs: UPLOAD_TIMEOUT_MS };
        await this.data(PathResultSchema, "/files/copy", opts);
    }

    // Overwrites files with the same names. The total must stay under 100MB.
    async upload(folder: string, files: { name: string; blob: Blob }[], owner?: string, signal?: AbortSignal): Promise<void> {
        const form = new FormData();
        form.append("path", folder);
        if (owner) form.append("site", owner);
        for (const file of files) form.append("files", file.blob, file.name);
        const schema = z.object({ paths: z.array(z.string()) });
        await this.data(schema, "/files/upload", { method: "POST", body: form, signal, timeoutMs: UPLOAD_TIMEOUT_MS });
    }

    // Sends a blob of any size in chunks and returns the upload id, for finishUpload or extractUpload.
    async bigUpload(blob: Blob, owner?: string, signal?: AbortSignal, onChunk?: (sent: number) => void): Promise<string> {
        const { id } = await this.data(z.object({ id: z.string().min(1) }), "/uploads", { method: "POST", query: { site: owner }, signal });
        let start = 0;
        do {
            const end = Math.min(start + BIG_UPLOAD_CHUNK_BYTES, blob.size);
            const body = blob.slice(start, end);
            await this.data(z.object({ size: z.number() }), `/uploads/${encodeURIComponent(id)}`, {
                method: "PUT",
                body,
                signal,
                timeoutMs: UPLOAD_TIMEOUT_MS
            });
            onChunk?.(end);
            start = end;
        } while (start < blob.size);
        return id;
    }

    // Moves a finished upload to 'path', overwriting any file there.
    async finishUpload(id: string, path: string, signal?: AbortSignal): Promise<void> {
        const opts: RequestOptions = { method: "POST", json: { path }, signal, timeoutMs: UPLOAD_TIMEOUT_MS };
        await this.data(PathResultSchema, `/uploads/${encodeURIComponent(id)}/finish`, opts);
    }

    // Extracts an uploaded zip into 'path', overwriting files with the same paths.
    async extractUpload(id: string, path: string, signal?: AbortSignal): Promise<void> {
        const opts: RequestOptions = { method: "POST", json: { path }, signal, timeoutMs: UPLOAD_TIMEOUT_MS };
        await this.data(PathResultSchema, `/uploads/${encodeURIComponent(id)}/extract`, opts);
    }

    getDrafts(domain: string, signal?: AbortSignal): Promise<Drafts> {
        return this.data(DraftsSchema, `/drafts/${encodeURIComponent(domain)}`, { signal });
    }

    // Returns how many changed files and folders went live.
    async publishDrafts(domain: string, signal?: AbortSignal): Promise<number> {
        const path = `/drafts/${encodeURIComponent(domain)}/publish`;
        const result = await this.data(z.object({ published: z.number() }), path, { method: "POST", signal, timeoutMs: UPLOAD_TIMEOUT_MS });
        return result.published;
    }

    // Without a path, discards every draft change of the site.
    async discardDrafts(domain: string, path?: string, signal?: AbortSignal): Promise<void> {
        await this.data(z.null(), `/drafts/${encodeURIComponent(domain)}/discard`, { method: "POST", json: { path }, signal });
    }
}

export const nekoweb = new NekowebClient(API_KEY, SESSION_TOKEN);
