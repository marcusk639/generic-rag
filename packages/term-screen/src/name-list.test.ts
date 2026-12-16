import { describe, expect, it } from "vitest";
import {
  columnValues,
  entriesFromNames,
  missingColumns,
  parseCsv,
} from "./name-list.js";

describe("entriesFromNames", () => {
  it("parses individuals, joint filers and entities, and drops exact repeats", () => {
    expect(
      entriesFromNames([
        "Quillfeather, Avery & Jordan",
        "Quillfeather, Avery and Jordan",
        "O'Rourke-Vance, Seán",
        "Brightwater Tile & Stone LLC",
        "  ",
        "Brightwater Tile & Stone LLC",
      ]),
    ).toEqual([
      { last: "Quillfeather", first: "Avery", spouseFirst: "Jordan" },
      { last: "Quillfeather", first: "Avery", spouseFirst: "Jordan" },
      { last: "O'Rourke-Vance", first: "Seán" },
      { entity: "Brightwater Tile & Stone LLC" },
    ]);
  });

  it("reads a business with a comma-separated suffix as an entity, not a person", () => {
    expect(
      entriesFromNames([
        "Brightwater Tile & Stone, LLC",
        "Quillfeather Family Trust, The",
        "Canarywood Holdings, Inc.",
        "Quillfeather, Avery",
      ]),
    ).toEqual([
      { entity: "Brightwater Tile & Stone, LLC" },
      { entity: "Quillfeather Family Trust, The" },
      { entity: "Canarywood Holdings, Inc." },
      { last: "Quillfeather", first: "Avery" },
    ]);
  });

  it("keeps a surname-only individual so the dictionary can count it as dropped", () => {
    expect(entriesFromNames(["Quillfeather,"])).toEqual([
      { last: "Quillfeather" },
    ]);
  });
});

describe("CSV helpers", () => {
  it("handles quoted commas, doubled quotes, CRLF and a BOM", () => {
    expect(parseCsv('﻿A,B\r\n"x, y","say ""hi"""\r\n')).toEqual([
      ["A", "B"],
      ["x, y", 'say "hi"'],
    ]);
  });

  it("collects the named columns, case-insensitively, skipping blanks", () => {
    const csv =
      'ID,CLIENT,client_group\n1,"Quillfeather, Avery",\n2,,Brightwater Group\n';
    expect(columnValues(csv, ["CLIENT", "CLIENT_GROUP"])).toEqual([
      "Quillfeather, Avery",
      "Brightwater Group",
    ]);
  });

  it("names the requested columns the header lacks (trimmed, case-insensitive)", () => {
    const csv = "Client Name , Code Name\nA,B\n";
    expect(missingColumns(csv, ["client name", "CODE NAME"])).toEqual([]);
    expect(missingColumns(csv, ["Client Name", "Codename"])).toEqual([
      "Codename",
    ]);
    expect(missingColumns("", ["Name"])).toEqual(["Name"]);
  });
});
