import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { nekoweb } from "../api.js";
import { normalizeEntryPath } from "../paths.js";
import { json, OVERWRITES, pathField, READ_ONLY, resolveDomain, responseFormatField, siteField, text } from "./common.js";

export function registerDraftTools(server: McpServer): void {
    server.registerTool(
        "nekoweb_get_drafts",
        {
            title: "Get drafts",
            description: `Show whether drafts are turned on for one of your Nekoweb sites, and list the changed files and folders waiting to be published.

Publish them with nekoweb_publish_drafts, or undo them with nekoweb_discard_drafts.

Example: "What haven't I published yet?" -> {}`,
            inputSchema: z.strictObject({ site: siteField, response_format: responseFormatField }),
            annotations: READ_ONLY
        },
        async ({ site, response_format }, ctx) => {
            const domain = await resolveDomain(site, ctx.mcpReq.signal);
            const drafts = await nekoweb.getDrafts(domain, ctx.mcpReq.signal);
            if (response_format === "json") return json({ site: domain, ...drafts });
            if (!drafts.enabled) return text(`Drafts are turned off for ${domain}, so changes go live immediately.`);
            if (drafts.changes.length === 0) return text(`${domain} has no unpublished changes.`);
            const lines = [`# ${drafts.changes.length} unpublished change(s) on ${domain}`, ""];
            for (const change of drafts.changes) {
                lines.push(`- ${change.status}: ${change.path}${change.type === "directory" ? "/" : ""}`);
            }
            return text(lines.join("\n"));
        }
    );

    server.registerTool(
        "nekoweb_publish_drafts",
        {
            title: "Publish drafts",
            description: `Publish every unpublished change of one of your Nekoweb sites, so visitors see it. Only works when drafts are turned on for the site.

Check what will go live with nekoweb_get_drafts first.

Example: "Publish my changes" -> {}`,
            inputSchema: z.strictObject({ site: siteField }),
            annotations: OVERWRITES
        },
        async ({ site }, ctx) => {
            const domain = await resolveDomain(site, ctx.mcpReq.signal);
            const published = await nekoweb.publishDrafts(domain, ctx.mcpReq.signal);
            return text(`Published ${published} change(s) on ${domain}.`);
        }
    );

    server.registerTool(
        "nekoweb_discard_drafts",
        {
            title: "Discard drafts",
            description: `Undo unpublished changes of one of your Nekoweb sites, returning files to their published version. Without 'path', discards every change. This cannot be undone.

Examples:
  - "Throw away all my unpublished changes" -> {}
  - "Undo my edits to the homepage" -> { path: "/mysite.nekoweb.org/index.html" }`,
            inputSchema: z.strictObject({
                site: siteField,
                path: pathField("/mysite.nekoweb.org/index.html")
                    .optional()
                    .describe("Path of one changed file or folder to undo, as nekoweb_get_drafts lists it. Omit to discard everything.")
            }),
            annotations: OVERWRITES
        },
        async ({ site, path }, ctx) => {
            const domain = await resolveDomain(site, ctx.mcpReq.signal);
            const pathname = path && normalizeEntryPath(path);
            await nekoweb.discardDrafts(domain, pathname, ctx.mcpReq.signal);
            return text(
                pathname ? `Discarded the unpublished changes to ${pathname}.` : `Discarded every unpublished change on ${domain}.`
            );
        }
    );
}
