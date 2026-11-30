import type { BotSummary } from "@/lib/bots/botTypes";
import { normalizeText } from "@/lib/format/sessionSearch";

/** A bot the person can @mention from a session: any bot of any profile on
 * this computer. */
export interface MentionTarget {
  profileId: string;
  profileLabel: string;
  botId: string;
  name: string;
  mascot: BotSummary["mascot"];
}

/** What a send carries when the message mentions a bot. */
export interface BotMention {
  profileId: string;
  botId: string;
  name: string;
}

export function mentionTargetsOf(profiles: ReadonlyArray<{ id: string; label: string }>, botsOf: (profileId: string) => readonly BotSummary[]): MentionTarget[] {
  return profiles.flatMap((profile) =>
    botsOf(profile.id).map((bot) => ({ profileId: profile.id, profileLabel: profile.label, botId: bot.id, name: bot.name, mascot: bot.mascot })),
  );
}

/** The bots whose name has every word typed after `@`, ignoring case and
 * accents; the whole list when nothing is typed. */
export function filterMentionTargets(query: string, targets: readonly MentionTarget[]): MentionTarget[] {
  const words = normalizeText(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...targets];
  return targets.filter((target) => {
    const name = normalizeText(target.name);
    return words.every((word) => name.includes(word));
  });
}

/** The text a mention leaves in the composer, ahead of the person's words. */
export function mentionToken(target: Pick<MentionTarget, "name">): string {
  return `@${target.name}`;
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Splits a message into the mention it carries and the rest: `picked` is
 * the bot chosen from the menu, and counts only while its `@name` is still
 * in the text (as a whole word) — edit the token and the message goes out as
 * a plain one. One mention per message: the first token is the one cut out. */
export function extractMention(text: string, picked: BotMention | null): { text: string; mention: BotMention | null } {
  if (!picked) return { text, mention: null };
  const token = new RegExp(`(^|\\s+)${escape(mentionToken(picked))}(?=\\s|$|[.,;:!?])`);
  if (!token.test(text)) return { text, mention: null };
  const rest = text
    .replace(token, "")
    .trim();
  return { text: rest, mention: picked };
}
