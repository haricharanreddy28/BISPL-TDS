/**
 * Spec-driven e-TDS statement renderer.
 *
 * The official record layout (record codes, field order, positions, delimiters, encoding, line endings and
 * FVU invocation) is NOT part of this code. It lives in specs/<FORM>/<fvu-version>.json and must be copied from
 * the official Protean / NSDL-TIN file-format specification for that form, financial year and FVU version.
 *
 * A spec whose status is not "verified" cannot be used to produce a production statement. The renderer itself is
 * pure and is exercised in tests with an explicitly synthetic fixture spec.
 */
import fs from 'node:fs';
import path from 'node:path';

export type FieldFormat = 'text' | 'integer' | 'rupees_2dp' | 'paise_rupees' | 'date_ddmmyyyy' | 'date_yyyymmdd' | 'rate_percent';

export interface FieldDef {
  name: string;
  /** Dotted path into the render context, e.g. "deductor.tan", "txn.tdsPaise", "challan.serialNo". */
  source: string;
  format: FieldFormat;
  required?: boolean;
  /** Fixed-width layout only. */
  width?: number;
  align?: 'left' | 'right';
  maxLength?: number;
}

export interface RecordDef {
  code: string;
  /** once: one record. perChallan: one per challan. perTransaction: one per TDS transaction (with its challan link). */
  scope: 'once' | 'perChallan' | 'perTransaction';
  fields: FieldDef[];
}

export interface FvuSpec {
  /** Arguments passed to `java`, after the jar. Placeholders: {jar} {input} {outdir}. Taken from the official FVU manual. */
  args: string[];
  /** Expected output file extension, e.g. ".fvu", as stated in the official documentation. */
  outputExtension: string;
  /** Regex matched against FVU stdout/stderr that the official documentation defines as the success marker. */
  successPattern: string;
  /** Regex whose matches are reported to the user as errors. */
  errorPattern: string;
}

export interface EtdsSpec {
  form: string;
  status: 'UNVERIFIED' | 'test_fixture' | 'verified';
  fvuVersion: string | null;
  sourceDocuments: string[];
  /** File name template for the statement given to FVU. Placeholders: {tan} {fy} {quarter} {form}. Defined by the official spec. */
  inputFileName: string | null;
  encoding: 'ascii' | 'utf8';
  lineEnding: '\r\n' | '\n';
  layout: 'delimited' | 'fixed';
  delimiter?: string;
  records: RecordDef[];
  fvu: FvuSpec | null;
}

export class SpecNotVerifiedError extends Error {
  constructor(form: string, status: string) {
    super(`The ${form} file specification has status "${status}". It must be verified against the official Protean/NSDL documentation before statements are generated.`);
    this.name = 'SpecNotVerifiedError';
  }
}

export function loadSpec(form: string, fvuVersion: string): EtdsSpec {
  const file = path.resolve(__dirname, '..', '..', 'specs', form, `fvu-${fvuVersion}.json`);
  if (!fs.existsSync(file)) {
    throw new SpecNotVerifiedError(form, `missing: ${path.relative(process.cwd(), file)}`);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8')) as EtdsSpec;
}

/** Throws unless the spec has been verified. Used by production code paths only. */
export function assertVerified(spec: EtdsSpec): void {
  if (spec.status !== 'verified') throw new SpecNotVerifiedError(spec.form, spec.status);
}

export type Ctx = Record<string, Record<string, unknown>>;

export class RenderError extends Error {
  constructor(public readonly issues: { record: string; index: number; field: string; message: string }[]) {
    super(`Statement rendering failed: ${issues.length} field issue(s)`);
    this.name = 'RenderError';
  }
}

function formatValue(value: unknown, format: FieldFormat): string {
  if (value === null || value === undefined) return '';
  switch (format) {
    case 'text':
      return String(value);
    case 'integer':
      return String(Math.trunc(Number(value)));
    case 'rupees_2dp':
      return (Number(value) / 100).toFixed(2);
    case 'paise_rupees':
      // Whole rupees, as required for TDS amounts that are rounded to the rupee.
      return String(Math.round(Number(value) / 100));
    case 'rate_percent':
      return (Number(value) / 100).toFixed(2);
    case 'date_ddmmyyyy': {
      const [y, m, d] = String(value).split('-');
      return `${d}/${m}/${y}`;
    }
    case 'date_yyyymmdd':
      return String(value).replace(/-/g, '');
  }
}

function getPath(ctx: Ctx, source: string): unknown {
  const [root, ...rest] = source.split('.');
  let cur: unknown = ctx[root];
  for (const key of rest) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function sanitiseText(s: string, spec: EtdsSpec): string {
  // Delimiter and line breaks cannot appear inside a value.
  let out = s;
  if (spec.delimiter && spec.layout === 'delimited') out = out.split(spec.delimiter).join(' ');
  return out.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Renders the statement body for the given data. Each record type is emitted in the order given by the spec.
 * Returns the file content and per-record counts. Throws RenderError listing every missing or invalid field.
 */
export function renderStatement(spec: EtdsSpec, data: { contexts: Ctx[][] }): { content: string; counts: Record<string, number> } {
  const issues: { record: string; index: number; field: string; message: string }[] = [];
  const lines: string[] = [];
  const counts: Record<string, number> = {};

  spec.records.forEach((rec, recIdx) => {
    const contexts = data.contexts[recIdx] ?? [];
    counts[rec.code] = 0;
    contexts.forEach((ctx, index) => {
      const values: string[] = [];
      rec.fields.forEach((f) => {
        const raw = getPath(ctx, f.source);
        const isEmpty = raw === undefined || raw === null || raw === '';
        if (isEmpty && f.required) {
          issues.push({ record: rec.code, index, field: f.name, message: `${f.name} is mandatory` });
        }
        let text = sanitiseText(formatValue(raw, f.format), spec);
        if (f.maxLength && text.length > f.maxLength) {
          issues.push({ record: rec.code, index, field: f.name, message: `${f.name} exceeds ${f.maxLength} characters` });
        }
        if (spec.layout === 'fixed' && f.width) {
          text = f.align === 'right' ? text.padStart(f.width) : text.padEnd(f.width);
          if (text.length > f.width) {
            issues.push({ record: rec.code, index, field: f.name, message: `${f.name} does not fit width ${f.width}` });
          }
        }
        values.push(text);
      });
      lines.push(spec.layout === 'delimited' ? values.join(spec.delimiter ?? '^') : values.join(''));
      counts[rec.code] += 1;
    });
  });

  if (issues.length) throw new RenderError(issues);
  return { content: lines.map((l) => l + spec.lineEnding).join(''), counts };
}
