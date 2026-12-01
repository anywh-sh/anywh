import { Mascot } from "@/components/bots/Mascot";
import { RowButton } from "@/components/ui/row-button";
import type { MentionTarget } from "@/lib/composer/mentions";
import { cn } from "@/lib/utils";

interface MentionMenuProps {
  items: MentionTarget[];
  selectedIndex: number;
  onHover: (index: number) => void;
  onPick: (target: MentionTarget) => void;
  /** Whether more than one profile has bots: only then is the profile worth a label. */
  showProfile: boolean;
}

/**
 * The popup of the `@` in a session's composer: the bots of every profile on
 * this computer, each with its mascot and name, and the profile it lives on
 * when there is more than one. Same surface as the `/` menu.
 */
export function MentionMenu({ items, selectedIndex, onHover, onPick, showProfile }: MentionMenuProps) {
  if (items.length === 0) return null;
  return (
    <ul className="z-50 max-h-56 w-60 overflow-y-auto border border-border bg-popover p-1 shadow-popover" data-testid="mention-menu">
      {items.map((target, index) => (
        <li key={`${target.profileId}/${target.botId}`}>
          <RowButton
            size="auto"
            onMouseEnter={() => onHover(index)}
            onClick={() => onPick(target)}
            className={cn(
              "flex items-center gap-2 px-2 py-1.5 text-[12.5px]",
              index === selectedIndex ? "bg-accent text-accent-foreground hover:bg-accent hover:text-accent-foreground" : "hover:bg-surface-hover",
            )}
          >
            <Mascot mascot={target.mascot} size={16} />
            <span className="min-w-0 flex-1 truncate">{target.name}</span>
            {showProfile && <span className="shrink-0 font-mono text-[10.5px] text-text-faint">{target.profileLabel}</span>}
          </RowButton>
        </li>
      ))}
    </ul>
  );
}
