import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { describeReset, nekoweb, type SiteInfo } from "../api.js";
import { normalizeDomain } from "../paths.js";
import { formatBytes, formatDate, json, READ_ONLY, responseFormatField, text } from "./common.js";

function formatSite(site: SiteInfo): string {
    return [
        `## ${site.title || "(untitled)"} — ${site.domain}${site.main ? " (main site)" : ""}`,
        `- URL: https://${site.domain}/`,
        ...(site.folder ? [`- Files folder: ${site.folder} (use this as the path prefix for file tools)`] : []),
        `- Views: ${site.views ?? 0} · Followers: ${site.followers ?? 0} · Updates: ${site.updates ?? 0}`,
        `- Created: ${formatDate(site.createdAt)} · Last updated: ${formatDate(site.updatedAt)}`
    ].join("\n");
}

export function registerSiteTools(server: McpServer): void {
    server.registerTool(
        "nekoweb_get_account",
        {
            title: "Get account",
            description: `Get the Nekoweb account that owns the API key: username, email, whether it has a paid (premium) tier, and when it was created.

Use nekoweb_list_sites for the account's sites.`,
            inputSchema: z.strictObject({ response_format: responseFormatField }),
            annotations: READ_ONLY
        },
        async ({ response_format }, ctx) => {
            const account = await nekoweb.getAccount(ctx.mcpReq.signal);
            if (response_format === "json") return json(account);
            const lines = [
                `# ${account.username}`,
                `- Email: ${account.email ?? "unknown"}`,
                `- Tier: ${account.premium ? `paid (tier ${account.premiumTier})` : "free"}`,
                `- Created: ${formatDate(account.createdAt)}`
            ];
            return text(lines.join("\n"));
        }
    );

    server.registerTool(
        "nekoweb_get_site_info",
        {
            title: "Get site info",
            description: `Get a Nekoweb site's title, domain, views, followers, update count and creation/update dates.

Without 'site', returns your main site. With 'site', looks up any public Nekoweb site (no API key needed).

Examples:
  - "How many views does my site have?" -> {}
  - "How popular is fairfruit.nekoweb.org?" -> { site: "fairfruit.nekoweb.org" }
Use nekoweb_list_sites to see every site on the account.`,
            inputSchema: z.strictObject({
                site: z
                    .string()
                    .min(1)
                    .max(253)
                    .optional()
                    .describe("Domain of a site, e.g. 'fairfruit.nekoweb.org'. Omit for your main site."),
                response_format: responseFormatField
            }),
            annotations: READ_ONLY
        },
        async ({ site, response_format }, ctx) => {
            const domain = site && normalizeDomain(site);
            const info = domain ? await nekoweb.getSite(domain, ctx.mcpReq.signal) : await nekoweb.getMainSite(ctx.mcpReq.signal);
            return response_format === "json" ? json(info) : text(formatSite(info));
        }
    );

    server.registerTool(
        "nekoweb_list_sites",
        {
            title: "List my sites",
            description: `List every site on the Nekoweb account that owns the API key, with domain, title, views, followers, dates and the folder that holds each site's files. The main site is marked.

Call this first to learn the folder to use in file paths, e.g. '/mysite.nekoweb.org'.

Use nekoweb_get_site_info for a single site.`,
            inputSchema: z.strictObject({ response_format: responseFormatField }),
            annotations: READ_ONLY
        },
        async ({ response_format }, ctx) => {
            const sites = await nekoweb.listSites(ctx.mcpReq.signal);
            if (response_format === "json") return json({ count: sites.length, sites });
            if (sites.length === 0) return text("This account has no sites.");
            return text(`# ${sites.length} site(s)\n\n${sites.map(formatSite).join("\n\n")}`);
        }
    );

    server.registerTool(
        "nekoweb_get_limits",
        {
            title: "Get limits",
            description: `Show the account's current API rate limits and storage use.

Rate limits: 'general' (most file operations), 'bigUploads' (chunked uploads over 95MB) and 'zip' (zip imports). Each has the maximum, how many requests remain, and when the counter resets. Storage: bytes and files used out of the account's maximum.

Call this before bulk operations, after a 429 error, or when an upload fails because storage is full.`,
            inputSchema: z.strictObject({ response_format: responseFormatField }),
            annotations: READ_ONLY
        },
        async ({ response_format }, ctx) => {
            const limits = await nekoweb.getLimits(ctx.mcpReq.signal);
            if (response_format === "json") return json(limits);
            const lines = ["# Nekoweb limits", ""];
            for (const name of ["general", "bigUploads", "zip"] as const) {
                const limit = limits[name];
                lines.push(`- **${name}**: ${limit.remaining}/${limit.limit} remaining (resets: ${describeReset(limit.reset)})`);
            }
            const { used, max, files, maxFiles } = limits.storage;
            lines.push(`- **storage**: ${formatBytes(used)} of ${formatBytes(max)} used, ${files} of ${maxFiles} files`);
            return text(lines.join("\n"));
        }
    );
}
