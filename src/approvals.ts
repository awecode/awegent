import type { ApprovalThreshold } from "./config.ts";
import { formatTime } from "./prompt.ts";

// ---------- Types ----------

/** What runs when a proposal is approved. `etag` is the file version the vote was about. */
export type ProposalAction =
  | { type: "r2.create"; key: string; content: string }
  | { type: "r2.delete"; key: string; etag: string }
  | { type: "r2.replace"; key: string; etag: string; content: string };

export interface Voter {
  id: string;
  name: string;
}

export interface Proposal {
  id: number;
  group_id: string;
  action: string;
  summary: string;
  requested_by_id: string;
  requested_by_name: string;
  voters: string;
  required_yes: number;
  status: "open" | "executed" | "failed" | "rejected" | "expired";
  result: string | null;
  vote_message_id: string | null;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
}

export interface Vote {
  proposal_id: number;
  voter_id: string;
  voter_name: string;
  vote: "yes" | "no";
  voted_at: number;
}

// ---------- Counting ----------

/** Yes votes needed out of `voterCount` members. Always at least 1. */
export function requiredYes(voterCount: number, threshold: ApprovalThreshold): number {
  let needed: number;
  if (threshold === "majority") needed = Math.floor(voterCount / 2) + 1;
  else if (threshold === "unanimous") needed = voterCount;
  else if ("count" in threshold) needed = threshold.count;
  else needed = Math.ceil((voterCount * threshold.percent) / 100);
  return Math.min(Math.max(needed, 1), Math.max(voterCount, 1));
}

export interface Tally {
  yes: Vote[];
  no: Vote[];
  /** Voters who have not voted yet. */
  waiting: Voter[];
  outcome: "approved" | "rejected" | "open";
}

/** Approved once enough yes votes are in; rejected once that can no longer happen. */
export function tally(voters: Voter[], votes: Vote[], needed: number): Tally {
  const allowed = new Set(voters.map((v) => v.id));
  const counted = votes.filter((v) => allowed.has(v.voter_id));
  const yes = counted.filter((v) => v.vote === "yes");
  const no = counted.filter((v) => v.vote === "no");
  const voted = new Set(counted.map((v) => v.voter_id));
  const waiting = voters.filter((v) => !voted.has(v.id));
  let outcome: Tally["outcome"] = "open";
  if (yes.length >= needed) outcome = "approved";
  else if (yes.length + waiting.length < needed) outcome = "rejected";
  return { yes, no, waiting, outcome };
}

// ---------- Telegram message ----------

export function voteKeyboard(proposalId: number) {
  return {
    inline_keyboard: [
      [
        { text: "✅ Approve", callback_data: `vote:${proposalId}:yes` },
        { text: "❌ Reject", callback_data: `vote:${proposalId}:no` },
      ],
    ],
  };
}

export function parseVoteData(data: string | undefined): { proposalId: number; vote: "yes" | "no" } | null {
  const match = /^vote:(\d+):(yes|no)$/.exec(data ?? "");
  return match ? { proposalId: Number(match[1]), vote: match[2] as "yes" | "no" } : null;
}

const STATUS_LINE: Record<Exclude<Proposal["status"], "open">, string> = {
  executed: "Approved and done.",
  failed: "Approved, but it failed.",
  rejected: "Rejected. Nothing was changed.",
  expired: "Expired without enough votes. Nothing was changed.",
};

/** The vote message text, rebuilt after every vote. */
export function renderProposal(proposal: Proposal, votes: Vote[], timeZone: string): string {
  const voters = JSON.parse(proposal.voters) as Voter[];
  const t = tally(voters, votes, proposal.required_yes);
  const names = (list: { voter_name: string }[]) => list.map((v) => v.voter_name).join(", ") || "nobody";
  const lines = [
    `Vote #${proposal.id}: ${proposal.requested_by_name} wants to ${proposal.summary}`,
    "",
    `Needs ${proposal.required_yes} of ${voters.length} yes votes.`,
    `Yes (${t.yes.length}): ${names(t.yes)}`,
    `No (${t.no.length}): ${names(t.no)}`,
  ];
  if (proposal.status === "open") {
    lines.push(`Waiting: ${t.waiting.map((v) => v.name).join(", ") || "nobody"}`);
    lines.push(`Closes ${formatTime(proposal.expires_at, timeZone)} (${timeZone}).`);
  } else {
    lines.push("", STATUS_LINE[proposal.status]);
    if (proposal.result) lines.push(proposal.result);
  }
  return lines.join("\n");
}

// ---------- Storage ----------

export async function upsertMember(
  db: D1Database,
  member: { groupId: string; userId: string; name: string; status: "member" | "left" },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO group_members (group_id, user_id, name, status, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (group_id, user_id) DO UPDATE SET name = excluded.name, status = excluded.status, updated_at = excluded.updated_at`,
    )
    .bind(member.groupId, member.userId, member.name, member.status, Date.now())
    .run();
}

/**
 * A note for when Telegram counts more people than the bot knows: it cannot list a group's members,
 * so people who never posted, joined, or were admins are missing from the vote. `memberCount`
 * includes this bot. Null when everyone is known (or the count could not be read).
 */
export function unknownMembersNote(voters: Voter[], memberCount: number | null): string | null {
  if (memberCount === null) return null;
  const missing = memberCount - 1 - voters.length;
  if (missing <= 0) return null;
  return (
    `Telegram counts ${memberCount - 1} people in the group, but only ${voters.length} are known (${voters.map((v) => v.name).join(", ")}). ` +
    `${missing === 1 ? "The other person" : `The other ${missing}`} cannot vote on this one: they have never posted in the group (other bots also count here). ` +
    "Anyone who should vote can send any message in the group; later votes will include them."
  );
}

export async function listMembers(db: D1Database, groupId: string): Promise<Voter[]> {
  const { results } = await db
    .prepare("SELECT user_id AS id, name FROM group_members WHERE group_id = ?1 AND status = 'member' ORDER BY name")
    .bind(groupId)
    .all<Voter>();
  return results;
}

export async function insertProposal(
  db: D1Database,
  p: {
    groupId: string;
    action: ProposalAction;
    summary: string;
    requestedBy: Voter;
    voters: Voter[];
    requiredYes: number;
    expiresAt: number;
  },
): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO proposals (group_id, action, summary, requested_by_id, requested_by_name, voters, required_yes,
                              status, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'open', ?8, ?9) RETURNING id`,
    )
    .bind(
      p.groupId,
      JSON.stringify(p.action),
      p.summary,
      p.requestedBy.id,
      p.requestedBy.name,
      JSON.stringify(p.voters),
      p.requiredYes,
      Date.now(),
      p.expiresAt,
    )
    .first<{ id: number }>();
  return row!.id;
}

export async function getProposal(db: D1Database, groupId: string, id: number): Promise<Proposal | null> {
  return db.prepare("SELECT * FROM proposals WHERE group_id = ?1 AND id = ?2").bind(groupId, id).first<Proposal>();
}

export async function listOpenProposals(db: D1Database, groupId: string): Promise<Proposal[]> {
  const { results } = await db
    .prepare("SELECT * FROM proposals WHERE group_id = ?1 AND status = 'open' ORDER BY id")
    .bind(groupId)
    .all<Proposal>();
  return results;
}

export async function listVotes(db: D1Database, proposalId: number): Promise<Vote[]> {
  const { results } = await db
    .prepare("SELECT * FROM votes WHERE proposal_id = ?1 ORDER BY voted_at")
    .bind(proposalId)
    .all<Vote>();
  return results;
}

/** Records or changes a member's vote. */
export async function castVote(db: D1Database, proposalId: number, voter: Voter, vote: "yes" | "no"): Promise<void> {
  await db
    .prepare(
      `INSERT INTO votes (proposal_id, voter_id, voter_name, vote, voted_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (proposal_id, voter_id) DO UPDATE SET vote = excluded.vote, voted_at = excluded.voted_at`,
    )
    .bind(proposalId, voter.id, voter.name, vote, Date.now())
    .run();
}

/** Closes an open proposal. Returns false if it was already closed (so only one caller acts on it). */
export async function closeProposal(
  db: D1Database,
  id: number,
  status: Exclude<Proposal["status"], "open">,
  result: string | null,
): Promise<boolean> {
  const outcome = await db
    .prepare("UPDATE proposals SET status = ?1, result = ?2, decided_at = ?3 WHERE id = ?4 AND status = 'open'")
    .bind(status, result, Date.now(), id)
    .run();
  return outcome.meta.changes > 0;
}

export async function setVoteMessageId(db: D1Database, id: number, messageId: string): Promise<void> {
  await db.prepare("UPDATE proposals SET vote_message_id = ?1 WHERE id = ?2").bind(messageId, id).run();
}

/** Sets the final status after running an approved action. */
export async function setProposalResult(
  db: D1Database,
  id: number,
  status: "executed" | "failed",
  result: string,
): Promise<void> {
  await db.prepare("UPDATE proposals SET status = ?1, result = ?2 WHERE id = ?3").bind(status, result, id).run();
}
