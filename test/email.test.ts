import { describe, expect, it } from "vitest";
import {
  attachmentFileName,
  authResults,
  bodyText,
  cleanAddress,
  emailFolder,
  fromOf,
  htmlToText,
  isGmailForwardingConfirmation,
  mediaTypeFor,
  parseEmail,
  senderAllowed,
  senderListed,
} from "../src/email.ts";
import { checkConfig, companyForEmail } from "../src/companies.ts";
import type { AwegentConfig, CompanyConfig } from "../src/config.ts";
import config, { acme, globex } from "./fixtures/config.ts";

const cloudflare = (results: string) => [{ key: "arc-authentication-results", value: `i=1; mx.cloudflare.net; ${results}` }];
const passAll = authResults(cloudflare("dkim=pass header.d=acme.test; dmarc=pass header.from=acme.test; spf=pass smtp.mailfrom=acme.test"));
const senders = ["boss@acme.test", "@reports.example.com"];

describe("authResults", () => {
  it("reads only Cloudflare's own verdict", () => {
    expect(passAll).toEqual({ spf: true, dmarc: true, known: true });
    expect(authResults(cloudflare("spf=fail; dmarc=fail"))).toEqual({ spf: false, dmarc: false, known: true });
    const forged = [{ key: "authentication-results", value: "evil.example; spf=pass; dmarc=pass" }];
    expect(authResults(forged)).toEqual({ spf: false, dmarc: false, known: false });
  });
});

describe("senders", () => {
  it("matches exact addresses and whole domains, ignoring case and +tags", () => {
    expect(cleanAddress(" Boss+caf_=acme=inbox.example.com@ACME.test ")).toBe("boss@acme.test");
    expect(senderListed("Boss+caf_=x@acme.test", senders)).toBe(true);
    expect(senderListed("anyone@reports.example.com", senders)).toBe(true);
    expect(senderListed("anyone@sub.reports.example.com", senders)).toBe(false);
    expect(senderListed("other@acme.test", senders)).toBe(false);
  });

  it("trusts the envelope sender on SPF and the From header on DMARC", () => {
    const spfOnly = authResults(cloudflare("spf=pass; dmarc=fail"));
    const dmarcOnly = authResults(cloudflare("spf=fail; dmarc=pass"));
    expect(senderAllowed("boss@acme.test", "x@elsewhere.test", spfOnly, senders)).toBe(true);
    expect(senderAllowed("x@elsewhere.test", "boss@acme.test", spfOnly, senders)).toBe(false);
    expect(senderAllowed("x@elsewhere.test", "boss@acme.test", dmarcOnly, senders)).toBe(true);
    expect(senderAllowed("boss@acme.test", "boss@acme.test", authResults(cloudflare("spf=fail; dmarc=fail")), senders)).toBe(false);
  });

  it("falls back to the envelope sender when Cloudflare gave no results", () => {
    const unknown = authResults([]);
    expect(senderAllowed("boss@acme.test", "x@y.test", unknown, senders)).toBe(true);
    expect(senderAllowed("x@y.test", "boss@acme.test", unknown, senders)).toBe(false);
  });

  it("recognises Gmail's forwarding confirmation only when it passes DMARC", () => {
    expect(isGmailForwardingConfirmation("bounce@google.com", "forwarding-noreply@google.com", passAll)).toBe(true);
    expect(isGmailForwardingConfirmation("x@evil.test", "forwarding-noreply@google.com", authResults(cloudflare("dmarc=fail")))).toBe(false);
  });
});

describe("parsing", () => {
  const raw = [
    "From: Ticket Reports <reports@reports.example.com>",
    "To: acme@inbox.example.com",
    "Subject: Daily sales",
    "Message-ID: <abc@reports.example.com>",
    "Date: Wed, 03 Dec 2026 10:00:00 +0000",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<p>Sold <b>12</b> &amp; counting</p><table><tr><td>A</td><td>5</td></tr></table>",
    "--b",
    "Content-Type: text/csv",
    'Content-Disposition: attachment; filename="sales.csv"',
    "",
    "tier,sold",
    "A,5",
    "--b--",
    "",
  ].join("\r\n");

  it("reads the sender, a text body from HTML, and attachments", async () => {
    const email = await parseEmail(raw);
    expect(fromOf(email)).toEqual({ address: "reports@reports.example.com", name: "Ticket Reports" });
    expect(email.subject).toBe("Daily sales");
    expect(bodyText(email)).toContain("Sold 12 & counting");
    expect(bodyText(email)).toContain("A\t5");
    expect(email.attachments.map((a) => a.filename)).toEqual(["sales.csv"]);
  });

  it("strips scripts and styles from HTML", () => {
    expect(htmlToText("<style>p{}</style><script>x()</script><p>Hi</p>").trim()).toBe("Hi");
  });

  it("makes safe file names and folders", async () => {
    expect(attachmentFileName("../../etc/passwd", 0, "text/plain")).toBe("_.._etc_passwd");
    expect(attachmentFileName(null, 1, "application/pdf")).toBe("attachment-2.pdf");
    expect(mediaTypeFor("Report.XLSX", "application/octet-stream")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(await emailFolder("<abc@x>", Date.UTC(2026, 11, 3))).toMatch(/^emails\/2026-12-03-[0-9a-f]{8}$/);
  });
});

describe("inbox config", () => {
  const withCompanies = (companies: Record<string, CompanyConfig>): AwegentConfig => ({ ...config, companies });

  it("finds the company by its address, ignoring case and +tags", () => {
    expect(companyForEmail("ACME+sales@inbox.example.com")?.companyKey).toBe("acme");
    expect(companyForEmail("globex@inbox.example.com")).toBeNull();
  });

  it("refuses a shared address, an unknown group, or no senders", () => {
    const sameAddress = { ...globex, email: { ...acme.email!, group: "-2001" } };
    expect(() => checkConfig(withCompanies({ acme, globex: sameAddress }))).toThrow("used by both");
    expect(() => checkConfig(withCompanies({ acme: { ...acme, email: { ...acme.email!, group: "-2001" } } }))).toThrow("not one of its groups");
    expect(() => checkConfig(withCompanies({ acme: { ...acme, email: { ...acme.email!, senders: [] } } }))).toThrow("senders is empty");
    expect(() => checkConfig(withCompanies({ acme: { ...acme, email: { ...acme.email!, address: "nope" } } }))).toThrow("not an email address");
  });
});

describe("email prompts", () => {
  const context = { groupTitle: "Founders", botUsername: "bot", now: 0, memories: "", tasks: "" };

  it("tells the model to follow the matched rule, or SKIP", async () => {
    const { buildInstructions, SKIP_REPLY } = await import("../src/prompt.ts");
    const text = buildInstructions(config, acme, acme.assistants.cofounders, {
      ...context,
      emailRule: { emails: "sales reports", instruction: "post the total", createdBy: "Asha" },
    });
    expect(text).toContain("matches the email rule set by Asha: for sales reports, post the total");
    expect(text).toContain(`reply with exactly ${SKIP_REPLY}`);
  });

  it("describes the inbox and its rules only in the inbox group", async () => {
    const { buildInstructions } = await import("../src/prompt.ts");
    const inbox = buildInstructions(config, acme, acme.assistants.cofounders, {
      ...context,
      inbox: { address: "acme@inbox.example.com", rules: "#1 for sales reports: post the total (set by Asha)" },
    });
    expect(inbox).toContain("forwarded to acme@inbox.example.com");
    expect(inbox).toContain("#1 for sales reports");
    expect(buildInstructions(config, acme, acme.assistants.cofounders, context)).not.toContain("add_email_rule");
  });
});
