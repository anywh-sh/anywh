import { describe, expect, it } from "vitest";
import { extractMention, filterMentionTargets, mentionTargetsOf, type BotMention, type MentionTarget } from "./mentions";

const target = (botId: string, name: string, profileId = "work"): MentionTarget => ({ profileId, profileLabel: profileId, botId, name, mascot: { character: "bip", tone: "sand" } });
const picked: BotMention = { profileId: "work", botId: "rev", name: "Eletrip revisor" };

describe("mention targets", () => {
  it("lists the bots of every profile, each with its profile", () => {
    const bots = { work: [{ id: "a", name: "A", mascot: { character: "bip", tone: "sand" } }], home: [{ id: "b", name: "B", mascot: { character: "chip", tone: "rose" } }] };
    const targets = mentionTargetsOf([{ id: "work", label: "Work" }, { id: "home", label: "Home" }], (id) => bots[id as keyof typeof bots] as never);
    expect(targets.map((each) => [each.profileId, each.profileLabel, each.botId])).toEqual([["work", "Work", "a"], ["home", "Home", "b"]]);
  });

  it("filters by every word of the name, ignoring case and accents", () => {
    const targets = [target("1", "Eletrip revisor"), target("2", "Release"), target("3", "Revisão diária")];
    expect(filterMentionTargets("rev", targets).map((each) => each.botId)).toEqual(["1", "3"]);
    expect(filterMentionTargets("revisao dia", targets).map((each) => each.botId)).toEqual(["3"]);
    expect(filterMentionTargets("", targets)).toHaveLength(3);
    expect(filterMentionTargets("zzz", targets)).toEqual([]);
  });
});

describe("extractMention", () => {
  it("cuts the token out and keeps the person's words, wherever the token sits", () => {
    expect(extractMention("@Eletrip revisor review the Android gaps", picked)).toEqual({ text: "review the Android gaps", mention: picked });
    expect(extractMention("please @Eletrip revisor take this", picked)).toEqual({ text: "please take this", mention: picked });
    expect(extractMention("take this @Eletrip revisor.", picked)).toEqual({ text: "take this.", mention: picked });
  });

  it("is a plain message when nothing was picked or the token was edited away", () => {
    expect(extractMention("@Eletrip revisor go", null)).toEqual({ text: "@Eletrip revisor go", mention: null });
    expect(extractMention("@Eletrip revis go", picked)).toEqual({ text: "@Eletrip revis go", mention: null });
    expect(extractMention("mail me@Eletrip revisor", picked).mention).toBeNull();
  });

  it("treats a name with regex characters literally", () => {
    const odd: BotMention = { profileId: "p", botId: "x", name: "C++ (bot)" };
    expect(extractMention("@C++ (bot) do it", odd)).toEqual({ text: "do it", mention: odd });
  });
});
