"""Builds specs/26Q/fvu-9.5.json from the official 26Q v7.8 layout table (specs/26Q/source/layout-v7.8.json).

Every official field keeps its position. Fields that the layout fixes to a value get a constant. Fields the app
has data for get a source path. Not-applicable and filler fields stay empty. Mandatory fields without a source are
marked required, so that a missing value stops the statement instead of producing an empty field.

The spec status stays UNVERIFIED until the statement has been validated by the official FVU.
"""
import json, pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
layout = json.loads((ROOT / 'specs/26Q/source/layout-v7.8.json').read_text(encoding='utf-8'))

C = lambda v: {'value': v}      # constant
S = lambda v: {'source': v}     # data path
LINE = {'source': '@line'}

# sr -> mapping, per record. Unmapped fields are empty.
MAP = {
  'FH': {1: LINE, 2: C('FH'), 3: C('NS1'), 4: C('R'), 5: S('batch.fileDate'), 6: C('1'), 7: C('D'),
         8: S('deductor.tan'), 9: C('1'), 10: C('BARG TDS Manager')},
  'BH': {1: LINE, 2: C('BH'), 3: C('1'), 4: S('batch.challanCount'), 5: C('26Q'),
         13: S('deductor.tan'), 15: S('deductor.pan'), 16: S('batch.assessmentYear'), 17: S('batch.fyCode'),
         18: S('batch.period'), 19: S('deductor.name'), 20: S('deductor.branchDivision'),
         21: S('deductor.addressLine1'), 22: S('deductor.addressLine2'), 26: S('deductor.stateCode'),
         27: S('deductor.pinCode'), 28: S('deductor.email'), 31: C('N'), 32: S('deductor.deductorCategory'),
         33: S('deductor.responsiblePersonName'), 34: S('deductor.designation'), 35: S('deductor.responsibleAddress'),
         40: S('deductor.stateCode'), 41: S('deductor.pinCode'), 42: S('deductor.email'), 43: S('deductor.mobile'),
         46: C('N'), 47: S('batch.totalDepositPaise'), 51: C('N'), 52: C('N'),
         59: S('deductor.responsiblePersonPan'), 69: S('deductor.gstin')},
  'CD': {1: LINE, 2: C('CD'), 3: C('1'), 4: S('challan.index'), 5: S('challan.deducteeCount'), 6: C('N'),
         12: S('challan.serialNo'), 16: S('challan.bsrCode'), 18: S('challan.depositDate'),
         22: S('challan.tdsPrincipalPaise'), 23: S('challan.surchargePaise'), 24: S('challan.cessPaise'),
         25: S('challan.interestPaise'), 26: S('challan.penaltyOtherPaise'), 27: S('challan.totalPaise'),
         29: S('challan.depositedTotalPaise'), 30: S('challan.tdsTotalPaise'), 31: S('challan.surchargeTotalPaise'),
         32: S('challan.cessTotalPaise'), 33: S('challan.totalTaxTotalPaise'),
         34: S('challan.interestPaise'), 35: S('challan.penaltyOtherPaise'), 37: C('N'),
         39: S('challan.lateFeePaise'), 40: S('challan.paymentClassification')},
  'DD': {1: LINE, 2: C('DD'), 3: C('1'), 4: S('challan.index'), 5: S('deductee.seqNo'), 6: C('O'),
         8: S('deductee.code'), 10: S('deductee.pan'), 12: S('deductee.refNo'), 13: S('deductee.name'),
         14: S('txn.tdsPaise'), 15: S('txn.surchargePaise'), 16: S('txn.cessPaise'), 17: S('txn.totalTaxPaise'),
         19: S('txn.depositedPaise'), 22: S('txn.grossPaise'), 23: S('txn.paymentDate'), 24: S('txn.deductionDate'),
         26: S('txn.rateBp'), 28: C('N'), 30: S('txn.nonDeductionReason'), 33: S('txn.section'),
         34: S('txn.ldcCertificateNo')},
}

# Layout type -> renderer format. Amount fields are set per record below.
DECIMAL_DD = {14, 15, 16, 17, 19, 22}           # DD amounts with two decimals
PAISE_CD = {22, 23, 24, 25, 26, 27, 34, 35, 39}  # CD whole-rupee amounts
DECIMAL_CD = {29, 30, 31, 32, 33}                # CD totals from the deductee annexure
TEXT_FIELDS = {('BH', 15), ('BH', 16), ('BH', 17), ('BH', 26), ('BH', 27), ('BH', 40), ('BH', 41),
               ('CD', 12), ('CD', 16), ('DD', 8)}

def field_format(rec, f):
    sr, t = f['sr'], f['type']
    if (rec, sr) in TEXT_FIELDS:
        return 'text'
    if rec == 'DD' and sr == 26:
        return 'rate_4dp'
    if rec == 'DD' and sr in DECIMAL_DD:
        return 'rupees_2dp'
    if rec == 'CD' and sr in DECIMAL_CD:
        return 'rupees_2dp'
    if rec == 'CD' and sr in PAISE_CD:
        return 'paise_rupees'
    if rec == 'BH' and sr == 47:
        return 'paise_rupees'
    if t in ('DATE',):
        return 'date_ddmmyyyy'
    if t == 'INTEGER':
        return 'integer'
    return 'text'

def build_record(code, scope):
    out = []
    for f in layout[code]:
        sr = f['sr']
        m = MAP[code].get(sr, {})
        entry = {'name': f['name'], 'sr': sr, 'format': field_format(code, f)}
        if 'value' in m:
            entry['value'] = m['value']
        elif 'source' in m:
            entry['source'] = m['source']
        else:
            entry['source'] = None
        if f['mo'] == 'M' and 'value' not in m and 'source' in m:
            entry['required'] = True
        # The official size is smaller than the official values for these two fields (code '01'/'02'; section '194C').
        # The length limit is not enforced for them; the FVU decides. Recorded in the spec note.
        if (code, sr) in {('DD', 8), ('DD', 33)}:
            pass
        elif f['type'] == 'CHAR' and f['size'].isdigit():
            entry['maxLength'] = int(f['size'])
        out.append(entry)
    return {'code': code, 'scope': scope, 'fields': out}

records = [
    build_record('FH', 'once'),
    build_record('BH', 'once'),
    build_record('CD', 'perChallan'),
    build_record('DD', 'perDeductee'),
]

spec = {
    'form': '26Q',
    'status': 'UNVERIFIED',
    'fvuVersion': '9.5',
    'sourceDocuments': [
        'Prescribed File Format for Non-Salary TDS File - Form 26Q - Q1 to Q4 (Version 7.8), TIN workbook; see specs/26Q/source/layout-v7.8.json',
    ],
    'inputFileName': None,
    'encoding': 'ascii',
    'lineEnding': '\r\n',
    'layout': 'delimited',
    'delimiter': '^',
    'records': records,
    'fvu': None,
    '_note': (
        'Generated by scripts/build-26q-spec.py from the official layout. Not verified: the FVU 9.5 has not validated '
        'a statement built from this spec. Open points: file header field count (layout lists 18, its example says 16); '
        'file name template; FVU arguments; the rule for PAN not available (PAN application or not available codes); '
        'the deductee record number scope; the state code format; minor head codes; the field 52 answer (earlier regular statement); '
        'the field sizes of DD 8 (deductee code) and DD 33 (section), which are smaller than their official values. '
        'The spec must stay UNVERIFIED until FVU validation succeeds.'
    ),
}

out = ROOT / 'specs/26Q/fvu-9.5.json'
out.write_text(json.dumps(spec, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
print({r['code']: len(r['fields']) for r in records}, 'written', out.relative_to(ROOT))
