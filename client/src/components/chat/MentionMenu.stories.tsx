import type { Meta, StoryObj } from "@storybook/react-vite";
import { MentionMenu } from "@/components/chat/MentionMenu";
import type { MentionTarget } from "@/lib/composer/mentions";

const TARGETS: MentionTarget[] = [
  { profileId: "work", profileLabel: "Work", botId: "rev", name: "Eletrip revisor", mascot: { character: "visor", tone: "chalk" } },
  { profileId: "work", profileLabel: "Work", botId: "ci", name: "CI watcher", mascot: { character: "headset", tone: "sage" } },
  { profileId: "home", profileLabel: "Personal", botId: "rel", name: "Release", mascot: { character: "chip", tone: "rose" } },
];

const meta = {
  title: "Chat/Mention menu",
  component: MentionMenu,
  args: { items: TARGETS, selectedIndex: 0, showProfile: true, onHover: () => {}, onPick: () => {} },
  decorators: [
    (Story) => (
      <div className="h-64 w-80 bg-background p-4">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof MentionMenu>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Bots of several profiles: each row names its profile. */
export const AllProfiles: Story = {};

/** The second row selected, as the arrow keys leave it. */
export const SecondSelected: Story = { args: { selectedIndex: 1 } };

/** One profile has bots: the profile label would only repeat. */
export const OneProfile: Story = { args: { items: TARGETS.slice(0, 2), showProfile: false } };

/** Nothing matches what was typed: no menu at all. */
export const NoMatch: Story = { args: { items: [] } };
