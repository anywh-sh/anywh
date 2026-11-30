import type { Meta, StoryObj } from "@storybook/react-vite";
import { BotPanelView } from "@/components/bots/BotPanel";
import { storyBotView, storyEmptyBot, storyMemory, storyProfile, storySoul } from "@/components/bots/botStoryData";

const meta = {
  title: "Bots/Panel",
  component: BotPanelView,
  args: { profile: storyProfile, bot: storyBotView, onOpenSession: () => undefined },
  decorators: [
    (Story) => (
      <div className="h-[640px] w-[400px] border border-border bg-bg-sidebar">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof BotPanelView>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Tasks by status (what needs the person first), closed ones folded, and the automations. */
export const Tasks: Story = {};

/** A new bot: nothing taken on yet, no automation. */
export const Empty: Story = { args: { bot: storyEmptyBot } };

/** A task with the bot's question, answerable in place. */
export const Question: Story = { args: { initialTask: 13 } };

/** A task at work: what makes it done, its agent, its history. */
export const Working: Story = { args: { initialTask: 12 } };

/** A task another bot handed over: who it came from, under its title. */
export const HandedOff: Story = { args: { initialTask: 15 } };

/** A handed-over task whose sender was deleted since. */
export const HandedOffSenderGone: Story = {
  args: { initialTask: 15, bot: { ...storyBotView, tasks: storyBotView.tasks.map((task) => (task.from ? { ...task, from: { ...task.from, name: null } } : task)) } },
};

const SESSION_TASK = {
  n: 16,
  title: "Android gaps",
  status: "planned" as const,
  from: { session: { profileId: "story", sessionId: "s-android", title: "Android gaps" } },
  notes: [{ text: "Review gaps A and B in client/src/components/chat/Composer.tsx.", at: Date.parse("2026-11-21T11:10:00Z") }],
  workers: [],
  createdAt: Date.parse("2026-11-21T11:10:00Z"),
  updatedAt: Date.parse("2026-11-21T11:10:00Z"),
};
const withSessionTask = { ...storyBotView, tasks: [...storyBotView.tasks, SESSION_TASK] };

/** A task the person handed over by mentioning the bot in a session: its title and a way back to it. */
export const FromSession: Story = { args: { initialTask: 16, bot: withSessionTask } };

/** The same, when the session lives on another profile: named, not linked. */
export const FromSessionOtherProfile: Story = {
  args: { initialTask: 16, bot: { ...storyBotView, tasks: [...storyBotView.tasks, { ...SESSION_TASK, from: { session: { profileId: "elsewhere", sessionId: "s-x", title: "Android gaps" } } }] } },
};

/** The bot asks to read or control sessions: one card each, above the tasks. */
export const AccessRequests: Story = {
  args: {
    bot: {
      ...storyBotView,
      accessRequests: [
        { id: "r1", profileId: "story", sessionId: "s-android", title: "Android gaps", level: "read", at: Date.parse("2026-11-21T11:15:00Z") },
        { id: "r2", profileId: "story", sessionId: "s-release", title: "Release notes", level: "control", at: Date.parse("2026-11-21T11:16:00Z") },
      ],
    },
  },
};

/** The bot's own conversation is waiting for the person. */
export const ConversationWaits: Story = { args: { bot: { ...storyBotView, conversationNeedsYou: true } } };

/** The gear's settings, in place of the task list: name and face, who it is,
 * memory, pausing or deleting. */
export const Settings: Story = { args: { initialSettings: true, settingsInitial: { soul: storySoul, memory: storyMemory } } };

/** Settings of a bot that may read one session and control another. */
export const SettingsWithAccess: Story = {
  args: {
    initialSettings: true,
    settingsInitial: { soul: storySoul, memory: storyMemory },
    bot: {
      ...storyBotView,
      sessionAccess: [
        { profileId: "story", sessionId: "s-android", level: "read", at: 1, title: "Android gaps" },
        { profileId: "story", sessionId: "s-release", level: "control", at: 2, title: "Release notes" },
        { profileId: "story", sessionId: "s-once", level: "read", at: 3, once: true, title: null },
      ],
    },
  },
};

/** Settings of a bot that remembers nothing yet. */
export const SettingsEmptyMemory: Story = { args: { initialSettings: true, settingsInitial: { soul: storySoul, memory: [] } } };
