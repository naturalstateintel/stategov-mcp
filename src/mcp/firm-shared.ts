/**
 * Small helpers shared by the firm workspace tools (`firm-tools.ts`) and the
 * StateGov Clips tools (`clip-tools.ts`). Kept apart so neither module imports
 * the other: both build their tool lists at load time.
 */
import { z } from 'zod'

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const intRange = (min: number, max: number, about: string) =>
  z.number().int().min(min).max(max).optional().describe(about)

export const uuidArg = (about: string) => z.string().regex(UUID, 'a UUID').describe(about)

export function norm(s: string | null | undefined): string {
  return (s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9@.\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Strip a leading title a person might type ("Rep.", "Senator"). */
export function stripTitle(s: string): string {
  return s.replace(/^(rep|representative|sen|senator|justice|jp|mayor|alderman|alderwoman|councilmember|director|dr|mr|mrs|ms)\.?\s+/, '')
}
