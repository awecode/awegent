import { describe, expect, it } from "vitest";
import { parseVoteData, renderProposal, requiredYes, tally, unknownMembersNote, type Proposal, type Vote } from "../src/approvals.ts";
import { cleanFilePath } from "../src/files.ts";

const voters = [
  { id: "1", name: "Asha" },
  { id: "2", name: "Ravi" },
  { id: "3", name: "Mina" },
  { id: "4", name: "Nabin" },
  { id: "5", name: "Sita" },
];
const vote = (voter_id: string, v: "yes" | "no"): Vote => ({
  proposal_id: 1,
  voter_id,
  voter_name: voters.find((x) => x.id === voter_id)?.name ?? "Stranger",
  vote: v,
  voted_at: 0,
});

describe("requiredYes", () => {
  it("majority is more than half of all members", () => {
    expect(requiredYes(5, "majority")).toBe(3);
    expect(requiredYes(4, "majority")).toBe(3);
    expect(requiredYes(1, "majority")).toBe(1);
  });
  it("supports unanimous, count, and percent, clamped to 1..members", () => {
    expect(requiredYes(5, "unanimous")).toBe(5);
    expect(requiredYes(5, { count: 2 })).toBe(2);
    expect(requiredYes(5, { count: 9 })).toBe(5);
    expect(requiredYes(5, { percent: 60 })).toBe(3);
    expect(requiredYes(5, { percent: 0 })).toBe(1);
    expect(requiredYes(0, "majority")).toBe(1);
  });
});

describe("tally", () => {
  it("stays open until enough yes votes", () => {
    expect(tally(voters, [vote("1", "yes"), vote("2", "yes")], 3).outcome).toBe("open");
    expect(tally(voters, [vote("1", "yes"), vote("2", "yes"), vote("3", "yes")], 3).outcome).toBe("approved");
  });
  it("rejects as soon as approval is no longer possible", () => {
    // 1 yes, 3 no, 1 waiting: at most 2 yes, 3 needed.
    const t = tally(voters, [vote("1", "yes"), vote("2", "no"), vote("3", "no"), vote("4", "no")], 3);
    expect(t.outcome).toBe("rejected");
    expect(t.waiting.map((v) => v.name)).toEqual(["Sita"]);
  });
  it("ignores votes from people who were not members at proposal time", () => {
    const t = tally(voters, [vote("1", "yes"), vote("2", "yes"), vote("99", "yes")], 3);
    expect(t.yes).toHaveLength(2);
    expect(t.outcome).toBe("open");
  });
});

describe("parseVoteData", () => {
  it("reads button data and rejects anything else", () => {
    expect(parseVoteData("vote:12:yes")).toEqual({ proposalId: 12, vote: "yes" });
    expect(parseVoteData("vote:12:maybe")).toBeNull();
    expect(parseVoteData(undefined)).toBeNull();
  });
});

describe("renderProposal", () => {
  const proposal: Proposal = {
    id: 7,
    group_id: "telegram:-100",
    action: "{}",
    summary: "delete the file notes/old.md",
    requested_by_id: "1",
    requested_by_name: "Asha",
    voters: JSON.stringify(voters.slice(0, 3)),
    required_yes: 2,
    status: "open",
    result: null,
    vote_message_id: null,
    created_at: 0,
    expires_at: Date.UTC(2026, 10, 9, 6, 15),
    decided_at: null,
  };
  it("shows the tally, who is waiting, and when it closes", () => {
    expect(renderProposal(proposal, [vote("1", "yes")], "Asia/Kathmandu")).toBe(
      [
        "Vote #7: Asha wants to delete the file notes/old.md",
        "",
        "Needs 2 of 3 yes votes.",
        "Yes (1): Asha",
        "No (0): nobody",
        "Waiting: Ravi, Mina",
        "Closes 2026-11-09 12:00 (Asia/Kathmandu).",
      ].join("\n"),
    );
  });
  it("shows the outcome once closed", () => {
    const text = renderProposal({ ...proposal, status: "executed", result: "Deleted notes/old.md." }, [], "UTC");
    expect(text.endsWith("Approved and done.\nDeleted notes/old.md.")).toBe(true);
  });
});

describe("cleanFilePath", () => {
  it("normalises slashes", () => {
    expect(cleanFilePath(" /notes//plan.md ")).toEqual({ ok: true, path: "notes/plan.md" });
  });
  it("rejects folders, dot segments, and control characters", () => {
    expect(cleanFilePath("notes/").ok).toBe(false);
    expect(cleanFilePath("../other-group/secret.md").ok).toBe(false);
    expect(cleanFilePath("notes/./a.md").ok).toBe(false);
    expect(cleanFilePath("a\u0000b").ok).toBe(false);
    expect(cleanFilePath("").ok).toBe(false);
  });
});

describe("unknownMembersNote", () => {
  const voters = [
    { id: "1", name: "Gita" },
    { id: "2", name: "Bikram" },
  ];

  it("says nothing when everyone is known or the count is missing", () => {
    expect(unknownMembersNote(voters, 3)).toBeNull(); // 2 people + this bot
    expect(unknownMembersNote(voters, null)).toBeNull();
  });

  it("names the known voters and counts the missing ones", () => {
    const note = unknownMembersNote(voters, 4)!;
    expect(note).toContain("Telegram counts 3 people");
    expect(note).toContain("only 2 are known (Gita, Bikram)");
    expect(note).toContain("The other person cannot vote");
    expect(unknownMembersNote(voters, 6)).toContain("The other 3 cannot vote");
  });
});
