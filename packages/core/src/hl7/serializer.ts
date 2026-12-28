import { DEFAULT_DELIMITERS, type Hl7Delimiters, type Hl7Field, type Hl7Message, type Hl7Segment } from "./types.js";
import { escapeHl7Text } from "./escape.js";

function serializeField(field: Hl7Field, delimiters: Hl7Delimiters): string {
  return field.reps.map((rep) => rep.join(delimiters.component)).join(delimiters.repetition);
}

function serializeSegment(segment: Hl7Segment, delimiters: Hl7Delimiters): string {
  if (segment.id === "MSH") {
    const encodingChars = segment.fields[2]?.raw ?? "";
    const rest = segment.fields.slice(3).map((f) => serializeField(f, delimiters));
    return ["MSH", encodingChars, ...rest].join(delimiters.field);
  }
  const rest = segment.fields.slice(1).map((f) => serializeField(f, delimiters));
  return [segment.id, ...rest].join(delimiters.field);
}

/** Serializes a structured HL7v2 message back to its pipe-delimited wire format (CR-separated segments). */
export function serializeHl7Message(message: Hl7Message): string {
  return message.segments.map((segment) => serializeSegment(segment, message.delimiters)).join("\r");
}

/** A component made of subcomponents, for `field`. Empty trailing subcomponents are trimmed. */
export function subcomponents(...parts: (string | undefined)[]): { subcomponents: string[] } {
  return { subcomponents: trimEnd(parts.map((part) => part ?? "")) };
}

function trimEnd(values: string[]): string[] {
  const kept = [...values];
  while (kept.length > 1 && kept[kept.length - 1] === "") kept.pop();
  return kept;
}

/**
 * Builds a field from plain text components (single repetition). Text holding a delimiter
 * is escaped (`&` becomes `\T\`). Empty trailing components are trimmed.
 */
export function field(...components: (string | { subcomponents: string[] } | undefined)[]): Hl7Field {
  const values = trimEnd(
    components.map((c) =>
      typeof c === "object" ? c.subcomponents.map((s) => escapeHl7Text(s)).join(DEFAULT_DELIMITERS.subcomponent) : escapeHl7Text(c ?? ""),
    ),
  );
  return { raw: values.join("^"), reps: [values] };
}

/** Joins fields into one field with a repetition for each. */
export function repeated(...fields: Hl7Field[]): Hl7Field {
  return { raw: fields.map((f) => f.raw).join("~"), reps: fields.flatMap((f) => f.reps) };
}

/** MSH-2, the one field whose delimiters are its value. */
export function encodingCharacters(): Hl7Field {
  const { component, repetition, escape, subcomponent } = DEFAULT_DELIMITERS;
  const raw = `${component}${repetition}${escape}${subcomponent}`;
  return { raw, reps: [[raw]] };
}

/** A blank field, used by `segment` to fill any index between 1 and the highest field passed in that wasn't explicitly given a value. */
export function emptyField(): Hl7Field {
  return { raw: "", reps: [[""]] };
}

/** Builds a segment from 1-indexed field values (index 0 is auto-filled with the segment id). */
export function segment(id: string, fields: Record<number, Hl7Field>): Hl7Segment {
  const maxIndex = Math.max(0, ...Object.keys(fields).map(Number));
  const arr: Hl7Field[] = [{ raw: id, reps: [[id]] }];
  for (let i = 1; i <= maxIndex; i++) {
    arr[i] = fields[i] ?? emptyField();
  }
  return { id, fields: arr };
}
