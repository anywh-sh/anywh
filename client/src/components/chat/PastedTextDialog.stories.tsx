import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { PastedTextDialog } from "@/components/chat/PastedTextDialog";

const CHECKLIST = `# Deploy checklist

1. Tag the release on main
2. Wait for the build matrix to go green
3. Smoke-test the installer on a clean VM
4. Publish the draft release
5. Announce in the changelog channel
6. Watch error rates for an hour
7. Roll back if p95 latency doubles
8. Close the milestone
9. Archive the release branch
10. Update the status page
11. Thank whoever was on call
12. Write down anything that surprised you`;

const LOG_LINE = (i: number) =>
  `2026-12-11T11:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.${String(i % 1000).padStart(3, "0")}Z INFO  [relay] session=4f2c turn=${String(i)} event=tool_result bytes=${String((i * 37) % 9000)}`;

/** A log of a few hundred lines — longer than the frame, so it scrolls. */
const LOG = Array.from({ length: 300 }, (_, i) => LOG_LINE(i)).join("\n");

/** About 1 MB: typing must stay instant, since the field is never re-rendered. */
const HUGE = Array.from({ length: 11000 }, (_, i) => LOG_LINE(i)).join("\n");

interface HarnessProps {
  name: string;
  text: string;
}

/** The dialog with the state its owner keeps: closing saves the text, and
 * the button opens it again with what was saved — the way the composer's
 * chip does. */
function Harness({ name, text }: HarnessProps) {
  const [saved, setSaved] = useState(text);
  const [open, setOpen] = useState(true);
  return (
    <>
      <Button variant="outline" className="m-4" onClick={() => setOpen(true)}>
        Open {name}
      </Button>
      {open && (
        <PastedTextDialog
          name={name}
          initialText={saved}
          onClose={(next) => {
            setSaved(next);
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

const meta = {
  title: "Chat/Composer/Pasted text",
  component: Harness,
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof Harness>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Just over the bounds that turn a paste into an attachment. */
export const Short: Story = {
  args: { name: "deploy-checklist.txt", text: CHECKLIST },
};

/** Longer than the frame: opens at the top, scrolls inside the field. */
export const Long: Story = {
  args: { name: "2026-12-11t11-00-00-000z-info-relay.txt", text: LOG },
};

/** About a megabyte of log. */
export const Huge: Story = {
  args: { name: "relay-log.txt", text: HUGE },
};
