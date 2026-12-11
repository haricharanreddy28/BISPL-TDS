/**
 * Spec-driven e-TDS statement renderer.
 *
 * The official record layout (record codes, field order, positions, delimiters, encoding, line endings and
 * FVU invocation) is NOT part of this code. It lives in specs/<FORM>/fvu-<version>.json and is derived from the
 * official Protean / TIN file-format workbook (see specs/26Q/source/layout-v7.8.json). A spec whose status is not
 * "verified" cannot be used to produce a production statement.
 *
 * Record order: records with scope "once" are written once; a "perChallan" record is followed by the
 * "perDeductee" records that belong to that challan, in the order given by the spec.
 */
import fs from 'node:fs';
import path from 'node:path';

export type FieldFormat =
  | 'text' | 'integer' | 'rupees_2dp' | 'paise_rupees' | 'rate_4dp' | 'date_ddmmyyyy' | 'date_yyyymmdd' | 'rate_percent';

export interface FieldDef {
  /** Field name as printed in the official layout. */
  name: string;
  /** Position in the official layout (1-based). Informational. */
  sr?: number;
  /** Dotted path into the render context. "@line" is the running line number. Omit or null for an empty field. */
  source?: string | null;
  /** Constant value written as-is (e.g. "FH", "NS1", "N"). Takes precedence over source. */
  value?: string;
  format: FieldFormat;
  required?: boolean;
  /** Fixed-width layout only. */
  width?: number;
  align?: 'left' | 'right';
  maxLength?: number;
}

export interface RecordDef {
  code: string;
  scope: 'once' | 'perChallan' | 'perDeductee';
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

/** Nested render context: once-records by code, and one entry per challan with its deductee contexts. */
export interface Ctx { [key: string]: unknown }
export interface StatementContext {
  once: Record<string, Ctx>;
  challans: { ctx: Ctx; deductees: Ctx[] }[];
}

export class RenderError extends Error {
  constructor(public readonly issues: { record: string; index: number; field: string; message: string }[]) {
    super(`Statement rendering failed: ${issues.length} field issue(s)`);
    this.name = 'RenderError';
  }
}

function formatValue(value: unknown, format: FieldFormat): { text: string; error?: string } {
  if (value === null || value === undefined || value === '') return { text: '' };
  switch (format) {
    case 'text':
      return { text: String(value) };
    case 'integer':
      return { text: String(Math.trunc(Number(value))) };
    case 'rupees_2dp':
      return { text: (Number(value) / 100).toFixed(2) };
    case 'paise_rupees': {
      const paise = Number(value);
      if (paise % 100 !== 0) return { text: '', error: 'must be a whole rupee amount (no paise)' };
      return { text: String(paise / 100) };
    }
    case 'rate_percent':
      return { text: (Number(value) / 100).toFixed(2) };
    case 'rate_4dp':
      // Input is basis points: 200 means 2.00 per cent, written as 2.0000.
      return { text: (Number(value) / 100).toFixed(4) };
    case 'date_ddmmyyyy': {
      const [y, m, d] = String(value).split('-');
      return { text: `${d}${m}${y}` };
    }
    case 'date_yyyymmdd':
      return { text: String(value).replace(/-/g, '') };
  }
}

function getPath(ctx: Ctx | undefined, source: string): unknown {
  if (!ctx) return undefined;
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
 * Renders the statement body. Throws RenderError listing every missing or invalid field.
 * Returns the file content and the number of records written per record code.
 */
export function renderStatement(spec: EtdsSpec, data: { contexts: StatementContext }): { content: string; counts: Record<string, number> } {
  const issues: { record: string; index: number; field: string; message: string }[] = [];
  const lines: string[] = [];
  const counts: Record<string, number> = {};
  let lineNo = 0;

  const emit = (rec: RecordDef, ctx: Ctx | undefined, index: number) => {
    lineNo += 1;
    const values: string[] = [];
    rec.fields.forEach((f) => {
      let text: string;
      if (f.value !== undefined) {
        text = f.value;
      } else if (f.source === '@line') {
        text = String(lineNo);
      } else if (!f.source) {
        text = '';
      } else {
        const raw = getPath(ctx, f.source);
        const formatted = formatValue(raw, f.format);
        if (formatted.error) issues.push({ record: rec.code, index, field: f.name, message: `${f.name} ${formatted.error}` });
        if (!formatted.text && f.required) issues.push({ record: rec.code, index, field: f.name, message: `${f.name} is mandatory` });
        text = sanitiseText(formatted.text, spec);
      }
      if (f.maxLength && text.length > f.maxLength) {
        issues.push({ record: rec.code, index, field: f.name, message: `${f.name} exceeds ${f.maxLength} characters` });
      }
      if (spec.layout === 'fixed' && f.width) {
        text = f.align === 'right' ? text.padStart(f.width) : text.padEnd(f.width);
        if (text.length > f.width) issues.push({ record: rec.code, index, field: f.name, message: `${f.name} does not fit width ${f.width}` });
      }
      values.push(text);
    });
    lines.push(spec.layout === 'delimited' ? values.join(spec.delimiter ?? '^') : values.join(''));
    counts[rec.code] = (counts[rec.code] ?? 0) + 1;
  };

  let k = 0;
  while (k < spec.records.length) {
    const rec = spec.records[k];
    if (rec.scope === 'once') {
      emit(rec, data.contexts.once[rec.code], 0);
      k += 1;
      continue;
    }
    if (rec.scope === 'perDeductee') {
      // A deductee record outside any challan group cannot be placed in the file.
      issues.push({ record: rec.code, index: 0, field: '-', message: 'deductee record has no challan parent in the spec' });
      k += 1;
      continue;
    }
    // perChallan: the challan record, then the deductee records that follow it in the spec.
    const children: RecordDef[] = [];
    let j = k + 1;
    while (j < spec.records.length && spec.records[j].scope === 'perDeductee') children.push(spec.records[j++]);
    data.contexts.challans.forEach((group, ci) => {
      emit(rec, group.ctx, ci);
      group.deductees.forEach((ded, di) => children.forEach((child) => emit(child, ded, di)));
    });
    k = j;
  }

  if (issues.length) throw new RenderError(issues);
  return { content: lines.map((l) => l + spec.lineEnding).join(''), counts };
}
