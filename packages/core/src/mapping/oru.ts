import { findSegment, findSegments, getComponent, getField, getRepetitions } from "../hl7/parser.js";
import { field, repeated, segment } from "../hl7/serializer.js";
import { DEFAULT_DELIMITERS, type Hl7Field, type Hl7Message, type Hl7Segment } from "../hl7/types.js";
import type { Bundle, DiagnosticReport, MessageHeader, Observation, Patient, Range } from "../fhir/types.js";
import { FhirValidationError } from "../fhir/types.js";
import {
  CODE_SYSTEMS,
  MappingTrail,
  buildMsa,
  buildMsh,
  buildSft,
  fhirDateTimeToHl7,
  hl7DateTimeToFhir,
  messageHeaderFromMsh,
  nextMessageControlId,
  nowHl7DateTime,
} from "./common.js";
import { buildPatientFromPid, buildPidFieldsFromPatient } from "./adt.js";
import { codeableConceptToCwe, cweToCodeableConcept, cweToSystemCodeableConcept, eiToIdentifier } from "./datatypes.js";
import { lookupVocabulary, reverseLookupVocabulary } from "./vocabulary.js";

const KNOWN_ORU_SEGMENTS = new Set(["MSH", "SFT", "MSA", "PID", "OBR", "OBX", "NTE"]);
const OBSERVATION_STATUS_TABLE = "table-hl70085-to-observation-status";
const REPORT_STATUS_TABLE = "table-hl70123-queries-to-diagnostic-report-status";
const INTERPRETATION_DISPLAY: Record<string, string> = {
  N: "Normal",
  H: "High",
  L: "Low",
  HH: "Critical high",
  LL: "Critical low",
  A: "Abnormal",
};

/** OBX-11 codes that the HL7 mapping table leaves out. */
const OTHER_RESULT_STATUSES: Record<string, Observation["status"]> = { I: "registered", R: "preliminary", S: "preliminary", U: "final" };
const COMPARATORS = ["<", "<=", ">=", ">"] as const;
const CODED_VALUE_TYPES = new Set(["CE", "CWE", "CNE", "CF"]);
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;

function parseReferenceRange(raw: string | undefined): (Range & { text?: string }) | undefined {
  if (!raw) return undefined;
  const m = /^([\d.]+)\s*-\s*([\d.]+)$/.exec(raw.trim());
  if (!m) return { text: raw.trim() };
  return { low: { value: Number(m[1]) }, high: { value: Number(m[2]) } };
}

/** No status is read as final, and one that is not in HL7 Table 0085 as unknown. */
function observationStatus(code: string | undefined): Observation["status"] {
  if (!code) return "final";
  const known = lookupVocabulary(OBSERVATION_STATUS_TABLE, code)?.code as Observation["status"] | undefined;
  return known ?? OTHER_RESULT_STATUSES[code] ?? "unknown";
}

/** OBX-5 by the type in OBX-2. A number that is not one, and any type without a FHIR shape, is kept as text. */
function observationValue(obx: Hl7Segment): Pick<Observation, "valueQuantity" | "valueCodeableConcept" | "valueString"> {
  const raw = getField(obx, 5);
  if (raw === undefined) return {};
  const type = getField(obx, 2);
  const unit = getComponent(obx, 6, 1) ?? getComponent(obx, 6, 2);
  const withUnit = unit ? { unit } : {};

  if (type === "NM" && NUMBER.test(raw.trim())) return { valueQuantity: { value: Number(raw), ...withUnit } };
  if (type === "SN") {
    const [comparator, first, separator, second] = [1, 2, 3, 4].map((n) => getComponent(obx, 5, n));
    const known = COMPARATORS.find((c) => c === comparator);
    if (first && NUMBER.test(first) && !separator && !second && (!comparator || known)) {
      return { valueQuantity: { value: Number(first), ...(known ? { comparator: known } : {}), ...withUnit } };
    }
    return { valueString: [comparator, first, separator, second].filter(Boolean).join("") };
  }
  if (type && CODED_VALUE_TYPES.has(type)) {
    const concept = cweToSystemCodeableConcept(obx.fields[5]);
    return concept ? { valueCodeableConcept: concept } : {};
  }
  return { valueString: (obx.fields[5]?.reps ?? []).map((rep) => rep.join("^")).join("\n") };
}

/** One OBR -> a DiagnosticReport without its results. */
function reportFromObr(obr: Hl7Segment, id: string, patient: Patient, trail: MappingTrail): DiagnosticReport {
  const code = cweToSystemCodeableConcept(obr.fields[4]);
  const resultStatusCode = getField(obr, 25);
  const reportStatus = lookupVocabulary(REPORT_STATUS_TABLE, resultStatusCode);
  const report: DiagnosticReport = {
    resourceType: "DiagnosticReport",
    id,
    status: (reportStatus?.code as DiagnosticReport["status"] | undefined) ?? "final",
    code: code ?? {},
    subject: { reference: `Patient/${patient.id}` },
    result: [],
  };
  if (code) trail.add("OBR-4", "DiagnosticReport.code", `${getComponent(obr, 4, 1) ?? "no code"} (${code.text ?? "n/a"})`);
  if (reportStatus?.code) {
    trail.add("OBR-25", "DiagnosticReport.status", reportStatus.code, `HL7 result status "${resultStatusCode}"`);
  }

  const orderIdentifiers = [];
  const placerOrderNumber = getComponent(obr, 2, 1);
  const fillerOrderNumber = getComponent(obr, 3, 1);
  if (placerOrderNumber) {
    orderIdentifiers.push({ value: placerOrderNumber, type: { coding: [{ code: "PLAC" }] } });
    trail.add("OBR-2", "DiagnosticReport.identifier", placerOrderNumber, "Placer order number");
  }
  if (fillerOrderNumber) {
    orderIdentifiers.push({ value: fillerOrderNumber, type: { coding: [{ code: "FILL" }] } });
    trail.add("OBR-3", "DiagnosticReport.identifier", fillerOrderNumber, "Filler order number");
  }
  if (orderIdentifiers.length > 0) report.identifier = orderIdentifiers;

  const category = getField(obr, 24);
  if (category) {
    report.category = [{ coding: [{ code: category }] }];
    trail.add("OBR-24", "DiagnosticReport.category[0]", category, "Diagnostic service section id");
  }

  const obrStart = hl7DateTimeToFhir(getField(obr, 7));
  const obrEnd = hl7DateTimeToFhir(getField(obr, 8));
  if (obrEnd && obrStart) {
    report.effectivePeriod = { start: obrStart, end: obrEnd };
    trail.add("OBR-7", "DiagnosticReport.effectivePeriod.start", obrStart);
    trail.add("OBR-8", "DiagnosticReport.effectivePeriod.end", obrEnd);
  } else if (obrStart) {
    report.effectiveDateTime = obrStart;
    trail.add("OBR-7", "DiagnosticReport.effectiveDateTime", obrStart);
  }

  const issued = hl7DateTimeToFhir(getField(obr, 22));
  if (issued) {
    report.issued = issued;
    trail.add("OBR-22", "DiagnosticReport.issued", issued);
  }

  return report;
}

/** ORU^R01 -> a Bundle with a Patient, a DiagnosticReport per OBR, and one Observation per OBX, which belongs to the OBR before it. Throws `FhirValidationError` when PID, OBR, or every OBX is missing; an individual OBX missing its observation identifier (OBX-3) is skipped with a warning instead. */
export function oruToFhir(message: Hl7Message): { bundle: Bundle; trail: MappingTrail } {
  const trail = new MappingTrail();
  const pid = findSegment(message, "PID");
  const obrSegments = findSegments(message, "OBR");
  const obxSegments = findSegments(message, "OBX");

  if (!pid) throw new FhirValidationError("ORU message is missing a required PID segment");
  if (obrSegments.length === 0) throw new FhirValidationError("ORU message is missing a required OBR segment");
  if (obxSegments.length === 0) throw new FhirValidationError("ORU message has no OBX (result) segments");

  const patient = buildPatientFromPid(pid, trail);
  const bundle: Bundle = { resourceType: "Bundle", type: "collection", entry: [{ resource: patient }] };

  const reports = obrSegments.map((obr, i) => reportFromObr(obr, `report-${i + 1}`, patient, trail));
  const reportOf = (obx: Hl7Segment): DiagnosticReport => {
    const position = message.segments.indexOf(obx);
    const before = obrSegments.filter((obr) => message.segments.indexOf(obr) < position).length;
    return reports[Math.max(0, before - 1)]!;
  };

  const observations: Observation[] = [];
  obxSegments.forEach((obx, i) => {
    const code = cweToSystemCodeableConcept(obx.fields[3]);
    if (!code) {
      trail.warn(`OBX segment #${i + 1} has no OBX-3 observation identifier and was skipped`);
      return;
    }
    // OBX-1 starts again under each OBR, so it is only unique in a message with one.
    const setId = (obrSegments.length === 1 ? getField(obx, 1) : undefined) ?? String(i + 1);
    const resultStatusCode = getField(obx, 11);
    const observation: Observation = {
      resourceType: "Observation",
      id: `observation-${setId}`,
      status: observationStatus(resultStatusCode),
      code,
      subject: { reference: `Patient/${patient.id}` },
    };
    trail.add(`OBX-3 (#${i + 1})`, `Observation[${i}].code`, `${getComponent(obx, 3, 1) ?? "no code"} (${code.text ?? "n/a"})`);
    trail.add(`OBX-1 (#${i + 1})`, `Observation[${i}].id`, observation.id ?? "");
    if (resultStatusCode) {
      trail.add(`OBX-11 (#${i + 1})`, `Observation[${i}].status`, observation.status, `HL7 result status "${resultStatusCode}"`);
    }

    const value = observationValue(obx);
    Object.assign(observation, value);
    const [valueField] = Object.keys(value);
    if (valueField) {
      const target = `Observation[${i}].${valueField}`;
      trail.add(`OBX-2 (#${i + 1})`, target, getField(obx, 2) ?? "n/a");
      trail.add(`OBX-5 (#${i + 1})`, value.valueQuantity ? `${target}.value` : target, getField(obx, 5) ?? "");
      if (value.valueQuantity?.unit) trail.add(`OBX-6 (#${i + 1})`, `${target}.unit`, value.valueQuantity.unit);
    }

    const range = parseReferenceRange(getField(obx, 7));
    if (range) {
      observation.referenceRange = [range];
      trail.add(`OBX-7 (#${i + 1})`, `Observation[${i}].referenceRange`, getField(obx, 7) ?? "");
    }

    const flags = getRepetitions(obx, 8).flatMap(([flag]) => (flag ? [flag] : []));
    if (flags.length > 0) {
      observation.interpretation = flags.map((flag) => ({
        coding: [{ system: CODE_SYSTEMS.observationInterpretation, code: flag, display: INTERPRETATION_DISPLAY[flag] ?? flag }],
      }));
      trail.add(`OBX-8 (#${i + 1})`, `Observation[${i}].interpretation`, flags.join(", "));
    }

    const obsTime = hl7DateTimeToFhir(getField(obx, 14));
    if (obsTime) {
      observation.effectiveDateTime = obsTime;
      trail.add(`OBX-14 (#${i + 1})`, `Observation[${i}].effectiveDateTime`, obsTime);
    }

    const method = cweToCodeableConcept(obx.fields[17]);
    if (method) {
      observation.method = method;
      trail.add(`OBX-17 (#${i + 1})`, `Observation[${i}].method`, getComponent(obx, 17, 1) ?? "");
    }

    const bodySite = cweToCodeableConcept(obx.fields[20]);
    if (bodySite) {
      observation.bodySite = bodySite;
      trail.add(`OBX-20 (#${i + 1})`, `Observation[${i}].bodySite`, getComponent(obx, 20, 1) ?? "");
    }

    const obxIdentifier = eiToIdentifier(obx.fields[21]);
    if (obxIdentifier) {
      observation.identifier = [obxIdentifier];
      trail.add(`OBX-21 (#${i + 1})`, `Observation[${i}].identifier[0]`, obxIdentifier.value ?? "");
    }

    const category = cweToCodeableConcept(obx.fields[29]);
    if (category) {
      observation.category = [category];
      trail.add(`OBX-29 (#${i + 1})`, `Observation[${i}].category[0]`, getComponent(obx, 29, 1) ?? "");
    }

    // NTE segments immediately following an OBX annotate that OBX, per HL7v2 convention
    // (and the IG's own "Segment NTE to Observation Map") — not the message as a whole, the
    // way NTE works for ORM/OML's single ServiceRequest.
    const obxIndex = message.segments.indexOf(obx);
    const notes: NonNullable<Observation["note"]> = [];
    for (let j = obxIndex + 1; j < message.segments.length && message.segments[j]!.id === "NTE"; j++) {
      const nte = message.segments[j]!;
      const text = getField(nte, 3);
      if (!text) continue;
      const noteTime = hl7DateTimeToFhir(getField(nte, 6));
      notes.push({ text, ...(noteTime ? { time: noteTime } : {}) });
      trail.add(`NTE-3 (OBX #${i + 1}, note #${notes.length})`, `Observation[${i}].note[${notes.length - 1}].text`, text);
      if (noteTime) trail.add(`NTE-6 (OBX #${i + 1}, note #${notes.length})`, `Observation[${i}].note[${notes.length - 1}].time`, noteTime);
    }
    if (notes.length > 0) observation.note = notes;

    observations.push(observation);
    reportOf(obx).result?.push({ reference: `Observation/${observation.id}` });
  });

  for (const report of reports) bundle.entry.push({ resource: report });
  for (const obs of observations) bundle.entry.push({ resource: obs });

  for (const seg of message.segments) {
    if (!KNOWN_ORU_SEGMENTS.has(seg.id)) {
      trail.warn(`${seg.id} segment has no FHIR mapping for this message type and was skipped`);
    }
  }

  bundle.entry.push({ resource: messageHeaderFromMsh(message, trail) });

  return { bundle, trail };
}

/** A DiagnosticReport -> its OBR. */
function obrFromReport(report: DiagnosticReport, setId: number, trail: MappingTrail): Hl7Segment {
  const code = codeableConceptToCwe(report.code);
  const obrFields: Record<number, Hl7Field> = { 1: field(String(setId)) };
  if (code) {
    obrFields[4] = field(...code);
    trail.add("DiagnosticReport.code", "OBR-4", `${code[0] || "no code"} (${code[1] || "n/a"})`);
  }
  const placerId = report.identifier?.find((i) => i.type?.coding?.[0]?.code === "PLAC");
  if (placerId?.value) {
    obrFields[2] = field(placerId.value);
    trail.add("DiagnosticReport.identifier", "OBR-2", placerId.value);
  }
  const fillerId = report.identifier?.find((i) => i.type?.coding?.[0]?.code === "FILL");
  if (fillerId?.value) {
    obrFields[3] = field(fillerId.value);
    trail.add("DiagnosticReport.identifier", "OBR-3", fillerId.value);
  }
  if (report.effectivePeriod?.start) {
    const t = fhirDateTimeToHl7(report.effectivePeriod.start) ?? "";
    obrFields[7] = field(t);
    trail.add("DiagnosticReport.effectivePeriod.start", "OBR-7", t);
    if (report.effectivePeriod.end) {
      const endT = fhirDateTimeToHl7(report.effectivePeriod.end) ?? "";
      obrFields[8] = field(endT);
      trail.add("DiagnosticReport.effectivePeriod.end", "OBR-8", endT);
    }
  } else if (report.effectiveDateTime) {
    const t = fhirDateTimeToHl7(report.effectiveDateTime) ?? "";
    obrFields[7] = field(t);
    trail.add("DiagnosticReport.effectiveDateTime", "OBR-7", t);
  }
  const categoryCode = report.category?.[0]?.coding?.[0]?.code;
  if (categoryCode) {
    obrFields[24] = field(categoryCode);
    trail.add("DiagnosticReport.category[0]", "OBR-24", categoryCode);
  }
  if (report.issued) {
    const t = fhirDateTimeToHl7(report.issued) ?? "";
    obrFields[22] = field(t);
    trail.add("DiagnosticReport.issued", "OBR-22", t);
  }
  const reportStatusCode = reverseLookupVocabulary(REPORT_STATUS_TABLE, report.status);
  if (reportStatusCode) {
    obrFields[25] = field(reportStatusCode);
    trail.add("DiagnosticReport.status", "OBR-25", reportStatusCode);
  }
  return segment("OBR", obrFields);
}

/** DiagnosticReports+Observations -> an ORU^R01 message: an OBR per report, followed by an OBX per Observation it references. An Observation no report references goes under the first. OBX are numbered from 1 through the message. Throws `FhirValidationError` when the bundle has no Patient or no DiagnosticReport. */
export function fhirToOru(bundle: Bundle): { message: Hl7Message; trail: MappingTrail } {
  const trail = new MappingTrail();
  const patient = bundle.entry.find((e) => e.resource.resourceType === "Patient")?.resource as Patient | undefined;
  const reports = bundle.entry.filter((e) => e.resource.resourceType === "DiagnosticReport").map((e) => e.resource as DiagnosticReport);
  const observations = bundle.entry.filter((e) => e.resource.resourceType === "Observation").map((e) => e.resource as Observation);

  if (!patient) throw new FhirValidationError("Bundle must contain a Patient resource to translate to an ORU message");
  if (reports.length === 0) throw new FhirValidationError("Bundle must contain a DiagnosticReport resource to translate to an ORU message");

  const delimiters = DEFAULT_DELIMITERS;
  const controlId = nextMessageControlId();
  const now = nowHl7DateTime();

  const messageHeader = bundle.entry.find((e) => e.resource.resourceType === "MessageHeader")?.resource as MessageHeader | undefined;
  const msh = buildMsh(trail, "ORU", "R01", controlId, now, messageHeader);
  const sft = buildSft(trail, messageHeader);
  const msa = buildMsa(trail, messageHeader);

  const pidFields = buildPidFieldsFromPatient(patient, trail);
  const pid = segment("PID", { 1: field("1"), ...pidFields });

  const segments = [msh, ...(sft ? [sft] : []), ...(msa ? [msa] : []), pid];

  const referenced = new Map(
    reports.flatMap((report, r) => (report.result ?? []).map((ref) => [ref.reference?.split("/")[1], r] as const)),
  );
  const ordered = reports.flatMap((_report, r) => observations.filter((obs) => (referenced.get(obs.id) ?? 0) === r));
  const firstOf = reports.map((_report, r) => ordered.findIndex((obs) => (referenced.get(obs.id) ?? 0) === r));
  const obrs = reports.map((report, r) => obrFromReport(report, r + 1, trail));
  obrs.forEach((obr, r) => {
    if (firstOf[r] === -1) segments.push(obr);
  });

  ordered.forEach((obs, i) => {
    const report = firstOf.indexOf(i);
    if (report !== -1) segments.push(obrs[report]!);
    const code = codeableConceptToCwe(obs.code);
    const obxFields: Record<number, Hl7Field> = { 1: field(String(i + 1)) };
    const codedValue = codeableConceptToCwe(obs.valueCodeableConcept);
    if (obs.valueQuantity) {
      const { comparator, value } = obs.valueQuantity;
      obxFields[2] = field(comparator ? "SN" : "NM");
      obxFields[5] = comparator ? field(comparator, String(value ?? "")) : field(String(value ?? ""));
      obxFields[6] = field(obs.valueQuantity.unit ?? "");
      trail.add(
        `Observation[${i}].valueQuantity`,
        `OBX-5 (#${i + 1})`,
        `${obs.valueQuantity.value} ${obs.valueQuantity.unit ?? ""}`.trim(),
      );
    } else if (codedValue) {
      obxFields[2] = field("CWE");
      obxFields[5] = field(...codedValue);
      trail.add(`Observation[${i}].valueCodeableConcept`, `OBX-5 (#${i + 1})`, codedValue.filter(Boolean).join(" "));
    } else if (obs.valueString) {
      obxFields[2] = field("ST");
      obxFields[5] = field(obs.valueString);
      trail.add(`Observation[${i}].valueString`, `OBX-5 (#${i + 1})`, obs.valueString);
    }
    if (code) {
      obxFields[3] = field(...code);
      trail.add(`Observation[${i}].code`, `OBX-3 (#${i + 1})`, `${code[0] || "no code"} (${code[1] || "n/a"})`);
    }
    const range = obs.referenceRange?.[0];
    if (range?.low?.value !== undefined && range.high?.value !== undefined) {
      obxFields[7] = field(`${range.low.value}-${range.high.value}`);
    } else if (range?.text) {
      obxFields[7] = field(range.text);
    }
    if (obxFields[7]) trail.add(`Observation[${i}].referenceRange`, `OBX-7 (#${i + 1})`, obxFields[7].raw);
    const flags = (obs.interpretation ?? []).flatMap((interpretation) => interpretation.coding?.[0]?.code ?? []);
    if (flags.length > 0) {
      obxFields[8] = repeated(...flags.map((flag) => field(flag)));
      trail.add(`Observation[${i}].interpretation`, `OBX-8 (#${i + 1})`, flags.join(", "));
    }
    const resultStatusCode = reverseLookupVocabulary(OBSERVATION_STATUS_TABLE, obs.status) ?? "F";
    obxFields[11] = field(resultStatusCode);
    trail.add(`Observation[${i}].status`, `OBX-11 (#${i + 1})`, resultStatusCode);
    if (obs.effectiveDateTime) {
      const t = fhirDateTimeToHl7(obs.effectiveDateTime) ?? "";
      obxFields[14] = field(t);
      trail.add(`Observation[${i}].effectiveDateTime`, `OBX-14 (#${i + 1})`, t);
    }
    if (obs.method?.coding?.[0]?.code) {
      const methodCoding = obs.method.coding[0];
      obxFields[17] = field(methodCoding.code ?? "", methodCoding.display ?? "");
      trail.add(`Observation[${i}].method`, `OBX-17 (#${i + 1})`, methodCoding.code ?? "");
    }
    if (obs.bodySite?.coding?.[0]?.code) {
      const bodySiteCoding = obs.bodySite.coding[0];
      obxFields[20] = field(bodySiteCoding.code ?? "", bodySiteCoding.display ?? "");
      trail.add(`Observation[${i}].bodySite`, `OBX-20 (#${i + 1})`, bodySiteCoding.code ?? "");
    }
    if (obs.identifier?.[0]?.value) {
      obxFields[21] = field(obs.identifier[0].value);
      trail.add(`Observation[${i}].identifier[0]`, `OBX-21 (#${i + 1})`, obs.identifier[0].value);
    }
    if (obs.category?.[0]?.coding?.[0]?.code) {
      const categoryCoding = obs.category[0].coding[0];
      obxFields[29] = field(categoryCoding.code ?? "", categoryCoding.display ?? "");
      trail.add(`Observation[${i}].category[0]`, `OBX-29 (#${i + 1})`, categoryCoding.code ?? "");
    }
    segments.push(segment("OBX", obxFields));

    obs.note?.forEach((note, noteIndex) => {
      const nteFields: Record<number, Hl7Field> = { 1: field(String(noteIndex + 1)), 3: field(note.text) };
      trail.add(`Observation[${i}].note[${noteIndex}].text`, `NTE-3 (OBX #${i + 1}, note #${noteIndex + 1})`, note.text);
      if (note.time) {
        const t = fhirDateTimeToHl7(note.time) ?? "";
        nteFields[6] = field(t);
        trail.add(`Observation[${i}].note[${noteIndex}].time`, `NTE-6 (OBX #${i + 1}, note #${noteIndex + 1})`, t);
      }
      segments.push(segment("NTE", nteFields));
    });
  });

  for (const entry of bundle.entry) {
    if (!["Patient", "DiagnosticReport", "Observation", "MessageHeader"].includes(entry.resource.resourceType)) {
      trail.warn(`${entry.resource.resourceType} resource has no HL7v2 ORU mapping and was skipped`);
    }
  }

  return { message: { segments, delimiters, messageType: "ORU^R01" }, trail };
}
