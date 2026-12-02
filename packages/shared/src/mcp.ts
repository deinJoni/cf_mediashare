/**
 * MCP tool contracts — structured inputs/outputs for the optional agent-facing
 * server. These schemas intentionally reuse the REST wire types; internal D1
 * rows and R2 keys are never part of this surface.
 */
import { z } from 'zod'
import { GroupSchema, ListMediaResponseSchema, MediaSchema, MeResponseSchema } from './contracts.js'
import { LIST_MAX_LIMIT, mediaUrl } from './constants.js'

/** Derivative tiers that are safe to expose as bounded MCP resources. */
export const MCP_DERIVATIVE_TIERS = ['thumb', 'display'] as const
export type McpDerivativeTier = (typeof MCP_DERIVATIVE_TIERS)[number]
export const McpDerivativeTierSchema = z.enum(MCP_DERIVATIVE_TIERS)

/** Default cap before a derivative is buffered and base64-encoded for MCP. */
export const MCP_MAX_RESOURCE_BYTES_DEFAULT = 8 * 1024 * 1024

/** Custom URI scheme whose reads always go back through the authenticated MCP server. */
export function mediaResourceUri(mediaId: string, tier: McpDerivativeTier): string {
  return `cf-mediashare://media/${encodeURIComponent(mediaId)}/${tier}`
}

/** `mediashare_whoami` output — same identity shape as `GET /api/me`. */
export const McpWhoamiOutputSchema = MeResponseSchema
export type McpWhoamiOutput = z.infer<typeof McpWhoamiOutputSchema>

/** `mediashare_list_groups` output. */
export const McpListGroupsOutputSchema = z.object({
  groups: z.array(GroupSchema),
})
export type McpListGroupsOutput = z.infer<typeof McpListGroupsOutputSchema>

/** `mediashare_list_media` input. */
export const McpListMediaInputSchema = z.object({
  groupId: z.string().min(1).describe('Group id returned by mediashare_list_groups'),
  limit: z
    .number()
    .int()
    .positive()
    .max(LIST_MAX_LIMIT)
    .optional()
    .describe(`Maximum items to return, up to ${LIST_MAX_LIMIT}`),
  cursor: z.string().optional().describe('Opaque nextCursor from a previous list_media result'),
})
export type McpListMediaInput = z.infer<typeof McpListMediaInputSchema>

/** `mediashare_list_media` output — same page shape as the REST gallery endpoint. */
export const McpListMediaOutputSchema = ListMediaResponseSchema
export type McpListMediaOutput = z.infer<typeof McpListMediaOutputSchema>

/** `mediashare_get_media` input. */
export const McpGetMediaInputSchema = z.object({
  mediaId: z.string().min(1).describe('Media id returned by mediashare_list_media'),
})
export type McpGetMediaInput = z.infer<typeof McpGetMediaInputSchema>

/** `mediashare_get_media` output. Custom `cf-mediashare:` URIs are read through MCP; derivative `/api` links require the caller's existing app authentication. Originals/downloads are intentionally omitted. */
export const McpGetMediaOutputSchema = z.object({
  media: MediaSchema,
  resources: z.object({
    thumb: z.string(),
    display: z.string(),
  }),
  links: z.object({
    thumb: z.string(),
    display: z.string(),
  }),
})
export type McpGetMediaOutput = z.infer<typeof McpGetMediaOutputSchema>

/** Build the derivative web links for one media item without exposing storage keys. */
export function mcpMediaLinks(mediaId: string): McpGetMediaOutput['links'] {
  return {
    thumb: mediaUrl(mediaId, 'thumb'),
    display: mediaUrl(mediaId, 'display'),
  }
}

/** Build the MCP resource references for the bounded JPEG derivatives. */
export function mcpMediaResources(mediaId: string): McpGetMediaOutput['resources'] {
  return {
    thumb: mediaResourceUri(mediaId, 'thumb'),
    display: mediaResourceUri(mediaId, 'display'),
  }
}
