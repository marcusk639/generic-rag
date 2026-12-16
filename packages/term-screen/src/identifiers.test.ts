import { describe, expect, it } from "vitest";
import { detectIdentifiers } from "./identifiers.js";

/** Every value here is synthetic. 078-05-1120 is the SSA-voided specimen number. */
const SSN = "078-05-1120";
const ITIN = "912-70-1234";
const EIN = "12-3456789";
const ROUTING = "123456780";
const ACCOUNT = "000123456789";

function categories(text: string): string[] {
  return detectIdentifiers(text).map((h) => h.category);
}

function spanText(text: string, locator: string): string {
  const m = /^chars:(\d+)-(\d+)$/.exec(locator);
  if (!m) throw new Error(`bad locator ${locator}`);
  return text.slice(Number(m[1]), Number(m[2]));
}

describe("detectIdentifiers", () => {
  it("finds a dash-formatted SSN and locates it exactly", () => {
    const text = `Client SSN on file: ${SSN}.`;
    const hits = detectIdentifiers(text);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.category).toBe("ssn");
    expect(spanText(text, hits[0]!.locator)).toBe(SSN);
  });

  it("finds a space-formatted SSN", () => {
    expect(categories("number 078 05 1120 here")).toEqual(["ssn"]);
  });

  it("finds an unformatted SSN only when a label anchors it", () => {
    expect(categories("SSN:\n078051120")).toEqual(["ssn"]);
    expect(categories("invoice 078051120 paid")).toEqual([]);
  });

  it("classifies a 9xx-prefixed value as an ITIN", () => {
    expect(categories(`ITIN ${ITIN}`)).toEqual(["itin"]);
    expect(categories("ITIN: 912701234")).toEqual(["itin"]);
  });

  it("finds an EIN", () => {
    const text = `Employer ID ${EIN}`;
    const hits = detectIdentifiers(text);
    expect(hits.map((h) => h.category)).toEqual(["ein"]);
    expect(spanText(text, hits[0]!.locator)).toBe(EIN);
  });

  it("finds a labelled routing number", () => {
    const text = `Routing number: ${ROUTING}`;
    const hits = detectIdentifiers(text);
    expect(hits.map((h) => h.category)).toEqual(["bank"]);
    expect(spanText(text, hits[0]!.locator)).toBe(ROUTING);
    expect(categories(`ABA ${ROUTING}`)).toEqual(["bank"]);
  });

  it("finds a labelled account number, including grouped digits", () => {
    const text = `Acct # ${ACCOUNT}`;
    const hits = detectIdentifiers(text);
    expect(hits.map((h) => h.category)).toEqual(["bank"]);
    expect(spanText(text, hits[0]!.locator)).toBe(ACCOUNT);
    expect(categories("account number is 0001 2345 6789")).toEqual(["bank"]);
  });

  it("finds every occurrence, not just the first", () => {
    expect(categories(`${SSN} and 219-09-9999`)).toEqual(["ssn", "ssn"]);
  });

  it("reports one hit when two patterns claim the same digits", () => {
    // Both the labelled-SSN and the account pattern match these nine digits.
    expect(categories("SSN acct# 078051120")).toEqual(["ssn"]);
  });

  it("is clean on ordinary SOP prose with dates, phone numbers and amounts", () => {
    expect(
      categories(
        "Step 3: on 2026-04-15 call 555-0142 and post $1,250.00 to Form 1040 line 15.",
      ),
    ).toEqual([]);
  });

  it("never puts the matched value in a locator", () => {
    for (const h of detectIdentifiers(`SSN ${SSN} EIN ${EIN} ABA ${ROUTING}`)) {
      expect(h.locator).toMatch(/^chars:\d+-\d+$/);
    }
  });

  describe("typographic and OCR variants (security review)", () => {
    it.each([
      ["non-breaking hyphen", "078\u201105\u20111120"],
      ["en dash", "078\u201305\u20131120"],
      ["minus sign", "078\u221205\u22121120"],
      ["soft hyphen inside", "078-0\u00AD5-1120"],
      ["zero-width space inside", "078-05\u200B-1120"],
      ["dot separators", "078.05.1120"],
      ["slash separators", "078/05/1120"],
      [
        "fullwidth digits",
        "\uFF10\uFF17\uFF18-\uFF10\uFF15-\uFF11\uFF11\uFF12\uFF10",
      ],
      ["inside a filename", "client_078-05-1120.pdf"],
      ["glued to a label", "SSN078-05-1120"],
      ["OCR letter O for 0", "078-05-112O"],
      ["OCR letter B for 8", "078-05-11B0"],
      ["OCR l for 1", "O78-05-l120"],
    ])("finds an SSN written with %s", (_name, value) => {
      expect(categories(`see ${value} here`)).toEqual(["ssn"]);
    });

    it("locates the original span even when folding drops characters", () => {
      const text = "x 078-0\u00AD5-1120 y";
      const hit = detectIdentifiers(text)[0]!;
      expect(spanText(text, hit.locator)).toBe("078-0\u00AD5-1120");
    });

    it("finds a labelled SSN in 3-3-3 grouping and with SS# / Social-Security labels", () => {
      expect(categories("SSN 078 051 120")).toEqual(["ssn"]);
      expect(categories("SS# 078051120")).toEqual(["ssn"]);
      expect(categories("Social-Security: 078051120")).toEqual(["ssn"]);
    });

    it("finds an unformatted EIN when labelled EIN, FEIN or employer ID", () => {
      expect(categories("EIN 123456789")).toEqual(["ein"]);
      expect(categories("FEIN: 123456789")).toEqual(["ein"]);
    });

    it("finds a routing number on the line after its label", () => {
      expect(categories(`Routing\n${ROUTING}`)).toEqual(["bank"]);
    });

    it("finds account numbers under checking and A/C labels", () => {
      expect(categories("Checking: 12345678")).toEqual(["bank"]);
      expect(categories("A/C 0012345678")).toEqual(["bank"]);
      expect(categories("Savings acct no. 1234 5678 9012")).toEqual(["bank"]);
    });

    it("does not read 'tin' inside another word as a label", () => {
      expect(categories("Continue with batch 078051120")).toEqual([]);
    });
  });

  it.each([
    "Reconcile the account as of 2024-01-15",
    "Accounts receivable aging 30 60 90 120",
    "Call the account manager at 555-123-4567",
    "checking 2024 01 05 invoices",
    "Chart of accounts 4000 5000 6000 7000",
    "Post to account 4000-1000-20",
    "Open the account\n1 2 3 4 5 6 7",
  ])("does not flood ordinary bookkeeping text: %s", (text) => {
    expect(categories(text)).toEqual([]);
  });

  it("repairs OCR confusions in labelled values and adjacent confusables", () => {
    expect(categories("SSN: l23456789")).toEqual(["ssn"]);
    expect(categories("lO3-45-6789")).toEqual(["ssn"]);
    expect(categories("1Z3-45-6789")).toEqual(["ssn"]);
  });

  it("leaves 4-5 digit chart-of-accounts codes alone", () => {
    expect(categories("Post to account 4000 and account 61200.")).toEqual([]);
  });

  it("caps the number of hits reported for one item", () => {
    const many = Array.from({ length: 500 }, () => SSN).join(" ");
    expect(detectIdentifiers(many).length).toBe(200);
  });
});
