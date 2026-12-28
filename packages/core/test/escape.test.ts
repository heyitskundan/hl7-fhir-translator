import { describe, expect, it } from "vitest";
import { escapeHl7Text, unescapeHl7Text } from "../src/hl7/escape.js";
import { fhirDateTimeToHl7, hl7DateTimeToFhir } from "../src/mapping/common.js";
import { parseHl7Message, translateFhirToHl7, translateHl7ToFhir } from "../src/index.js";
import type { Bundle, Patient } from "../src/index.js";

const segmentOf = (message: string, id: string) => message.split("\r").find((line) => line.startsWith(id)) ?? "";
const patient: Patient = {
  resourceType: "Patient",
  id: "p1",
  identifier: [
    { system: "urn:oid:1.2.3", value: "A|1", assigner: { display: "City & Sons" } },
    { system: "https://example.org/mrn", value: "B2" },
    { value: "111", type: { coding: [{ code: "SS" }] } },
  ],
  name: [{ family: "O^Brien", given: ["Jo~Ann", "back\\slash"] }],
  birthDate: "1990-05-15",
  address: [{ line: ["1 High St", "Flat 2"], city: "Leeds" }],
};
const bundle = (extra: Partial<Bundle> = {}, resources: Bundle["entry"] = []): string =>
  JSON.stringify({ resourceType: "Bundle", type: "message", entry: [{ resource: patient }, ...resources], ...extra });
const header = (code: string) => ({
  resource: {
    resourceType: "MessageHeader" as const,
    eventCoding: { code },
    source: { name: "BuildEMR", endpoint: "urn:x" },
    sender: { display: "North Clinic" },
    destination: [{ name: "LAB", endpoint: "urn:y", receiver: { display: "City Lab" } }],
  },
});

describe("escaping", () => {
  it("escapes every delimiter and line break, and reads them back", () => {
    const text = "a|b^c~d\\e&f\ng";
    expect(escapeHl7Text(text)).toBe("a\\F\\b\\S\\c\\R\\d\\E\\e\\T\\f\\.br\\g");
    expect(unescapeHl7Text(escapeHl7Text(text))).toBe(text);
  });

  it("leaves sequences it does not know, and lone escape characters, as written", () => {
    expect(unescapeHl7Text("\\H\\bold\\N\\ 50\\")).toBe("\\H\\bold\\N\\ 50\\");
  });

  it("keeps a patient's text inside its own fields, both ways", () => {
    const { translated } = translateFhirToHl7(bundle());
    expect(() => parseHl7Message(translated)).not.toThrow();
    expect(segmentOf(translated, "PID").split("|")[5]).toBe("O\\S\\Brien^Jo\\R\\Ann^back\\E\\slash");
    const back = JSON.parse(translateHl7ToFhir(translated).translated) as Bundle;
    const read = back.entry.map((e) => e.resource).find((r): r is Patient => r.resourceType === "Patient");
    expect(read?.name?.[0]).toMatchObject({ family: "O^Brien", given: ["Jo~Ann", "back\\slash"] });
    expect(read?.address?.[0]?.line).toEqual(["1 High St", "Flat 2"]);
  });
});

describe("dates", () => {
  it("keeps a year or month as exact as it was", () => {
    expect([fhirDateTimeToHl7("1990"), fhirDateTimeToHl7("1990-05")]).toEqual(["1990", "199005"]);
    expect([hl7DateTimeToFhir("1990"), hl7DateTimeToFhir("199005")]).toEqual(["1990", "1990-05"]);
  });

  it("keeps the zone of a time", () => {
    expect(fhirDateTimeToHl7("2026-12-28T10:00:00.250-05:00")).toBe("20261228100000-0500");
    expect(hl7DateTimeToFhir("20261228100000-0500")).toBe("2026-12-28T10:00:00-05:00");
  });
});

describe("outgoing ADT header", () => {
  it("lists every identifier with its assigning authority", () => {
    const pid = segmentOf(translateFhirToHl7(bundle()).translated, "PID").split("|");
    expect(pid[3]).toBe("A\\F\\1^^^City \\T\\ Sons&1.2.3&ISO^MR~B2^^^&https://example.org/mrn&URI^MR");
    expect(pid[19]).toBe("111");
  });

  it("takes the trigger, facilities, control ID and time from the bundle", () => {
    const { translated } = translateFhirToHl7(
      bundle({ identifier: { value: "C-1" }, timestamp: "2026-12-28T10:00:00+05:30" }, [header("A08")]),
    );
    expect(segmentOf(translated, "MSH")).toBe(
      "MSH|^~\\&|BuildEMR|North Clinic|LAB|City Lab|20261228100000+0530||ADT^A08^ADT_A01|C-1|P|2.5",
    );
    expect(segmentOf(translated, "EVN")).toBe("EVN|A08|20261228100000+0530");
    expect(segmentOf(translated, "PV1")).toBe("PV1|1|N");
  });

  it("ignores a trigger that is not an ADT patient event", () => {
    expect(segmentOf(translateFhirToHl7(bundle({}, [header("R01")])).translated, "MSH")).toContain("|ADT^A01|");
  });

  it("names an allergen that has no code, and the coding system of one that does", () => {
    const allergy = (code: object) => ({
      resource: { resourceType: "AllergyIntolerance" as const, patient: { reference: "Patient/p1" }, code },
    });
    const { translated } = translateFhirToHl7(
      bundle({}, [
        allergy({ text: "Dust" }),
        allergy({ coding: [{ system: "http://snomed.info/sct", code: "91935009", display: "Peanut" }] }),
      ]),
    );
    const al1 = translated.split("\r").filter((line) => line.startsWith("AL1"));
    expect(al1.map((line) => line.split("|")[3])).toEqual(["^Dust", "91935009^Peanut^SCT"]);
  });
});
