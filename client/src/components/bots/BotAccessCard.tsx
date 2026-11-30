import { useState } from "react";
import { KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useProfiles } from "@/hooks/profiles/useProfiles";
import { useDict } from "@/i18n";
import { fillTemplate } from "@/lib/bots/botActivity";
import type { SessionAccessRequest } from "@/lib/bots/botTypes";

export type AccessDecision = "always" | "once" | "deny";

interface BotAccessCardProps {
  botName: string;
  request: SessionAccessRequest;
  /** Resolves when the relay took the decision; rejects when it did not. */
  onDecide: (decision: AccessDecision) => Promise<void>;
}

/**
 * A bot asking to read or control one of the person's sessions: what it
 * wants, where the session lives, and the three answers. The card goes away
 * with the request (the relay drops it once decided), so a decision that
 * did not reach the relay keeps the card and says so.
 */
export function BotAccessCard({ botName, request, onDecide }: BotAccessCardProps) {
  const dict = useDict();
  const profiles = useProfiles();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const copy = dict.bots.access;
  const where = profiles.find((each) => each.id === request.profileId)?.label ?? request.profileId;
  const decide = (decision: AccessDecision): void => {
    setBusy(true);
    setFailed(false);
    onDecide(decision).then(
      () => setBusy(false),
      () => {
        setBusy(false);
        setFailed(true);
      },
    );
  };
  return (
    <div className="mx-1 mt-3 flex flex-col gap-2 border border-primary/40 px-3 py-2.5" data-testid="bot-access-card">
      <p className="flex items-start gap-2 text-[13px] leading-snug text-foreground">
        <KeyRound className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden />
        <span className="min-w-0">{fillTemplate(request.level === "read" ? copy.requestRead : copy.requestControl, { name: botName, title: request.title })}</span>
      </p>
      {profiles.length > 1 && <p className="pl-[22px] font-mono text-[10.5px] text-text-faint">{fillTemplate(copy.inProfile, { profile: where })}</p>}
      <div className="flex flex-wrap gap-1.5 pl-[22px]">
        <Button size="xs" disabled={busy} onClick={() => decide("always")}>
          {copy.always}
        </Button>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => decide("once")}>
          {copy.once}
        </Button>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => decide("deny")}>
          {copy.deny}
        </Button>
      </div>
      {failed && <p className="pl-[22px] text-xs text-destructive">{dict.bots.panel.actionFailed}</p>}
    </div>
  );
}
