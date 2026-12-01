import { useMemo } from "react";
import { useProfiles } from "@/hooks/profiles/useProfiles";
import { getBots, useBotsVersion } from "@/lib/bots/botsStore";
import { mentionTargetsOf, type MentionTarget } from "@/lib/composer/mentions";

/** The bots a session can @mention: every bot of every profile, kept current
 * as the relays list them. */
export function useMentionTargets(): MentionTarget[] {
  const profiles = useProfiles();
  const version = useBotsVersion();
  // `version` is the memo's key for the store, which is read outside React.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => mentionTargetsOf(profiles, getBots), [profiles, version]);
}
