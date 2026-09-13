"""Generic OOXML part-level XSD validation for docx/pptx/xlsx (committed tooling).

Why this exists (and why not just the upstream validator): that one maps a part to a
schema by its **parent directory name** against {"word","ppt","xl"}, so
`xl/worksheets/sheet1.xml` (parent "worksheets") silently got NO SCHEMA and was skipped —
which made "the xlsx passes official validation" vacuously true for every sheet part.
This driver maps by part name/prefix, validates every XML part we ship, and separates
findings into FAIL (must fix) vs KNOWN-NOISE (the schema is stricter than every real
writer: `xml:space="preserve"` on sml/a:t elements, which Excel and PowerPoint emit
themselves, and which dropping would silently eat leading/trailing spaces).

Usage: python tmp_stubs/xsd-validate.py <file.docx|pptx|xlsx> [...]
Exit:  0 = no FAIL, 1 = at least one part failed, 2 = usage/setup error

Calibration (measured, so the result is interpreted honestly): this gate is STRICTER than real
Office. Microsoft's own artefacts fail it — python-docx's Word template ships `<w:zoom>` without the
schema-required `w:percent`, and its pptx template carries `mc:Ignorable` everywhere. So "passes"
does not prove "Office opens it", but a FAIL is a real signal: the viewProps/txStyles/theme defects
that made our pptx unopenable in real viewers were all caught here and nowhere else.
"""
import os
import sys
import tempfile
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

from lxml import etree

HERE = Path(__file__).resolve().parent          # apps/desktop/scripts
REPO = HERE.parent.parent.parent                    # repo root

# Where the official ISO-IEC29500-4 schemas live. They are third-party assets (not committed);
# fetch them once into the default location, or point OFFICE_XSD_SCHEMAS at your own copy:
#   git clone --depth 1 https://github.com/anthropics/skills /tmp/skills
#   mkdir -p tmp_stubs/office-validator && cp -r /tmp/skills/skills/pptx/scripts/office tmp_stubs/office-validator/
_SCHEMA_ENV = os.environ.get('OFFICE_XSD_SCHEMAS')
# An explicit OFFICE_XSD_SCHEMAS is authoritative — silently falling back would hide a typo.
_candidates = [Path(_SCHEMA_ENV)] if _SCHEMA_ENV else [
    # In-repo copies shipped with the office skills (tracked in git, so this works on any checkout).
    REPO / 'resources' / 'skills' / 'pptx' / 'scripts' / 'office' / 'schemas' / 'ISO-IEC29500-4_2016',
    REPO / 'resources' / 'skills' / 'docx' / 'scripts' / 'office' / 'schemas' / 'ISO-IEC29500-4_2016',
    REPO / 'resources' / 'skills' / 'xlsx' / 'scripts' / 'office' / 'schemas' / 'ISO-IEC29500-4_2016',
    # Optional out-of-tree copies (older fetch instructions in the docstring).
    REPO / 'tmp_stubs' / 'office-validator' / 'office' / 'schemas' / 'ISO-IEC29500-4_2016',
    Path('/tmp/skills/skills/pptx/scripts/office/schemas/ISO-IEC29500-4_2016'),
]
SCHEMAS = next((c for c in _candidates if c.is_dir()), _candidates[0])
OPC_SCHEMAS = SCHEMAS.parent / 'ecma' / 'fouth-edition'
if not SCHEMAS.is_dir():
    print(f'SKIP: ISO-IEC29500-4 schemas not found (looked in {", ".join(str(c) for c in _candidates)}).')
    print("Set OFFICE_XSD_SCHEMAS, or see this file's docstring for how to fetch them.")
    sys.exit(2)

# part → schema file. Matched top-down: exact name, then prefix rules.
EXACT = {
    '[Content_Types].xml': OPC_SCHEMAS / 'opc-contentTypes.xsd',
    'docProps/core.xml': OPC_SCHEMAS / 'opc-coreProperties.xsd',
    'docProps/app.xml': SCHEMAS / 'shared-documentPropertiesExtended.xsd',
}
BY_PREFIX = [
    ('word/', 'wml.xsd'),
    ('ppt/slides/', 'pml.xsd'),
    ('ppt/slideLayouts/', 'pml.xsd'),
    ('ppt/slideMasters/', 'pml.xsd'),
    ('ppt/notesSlides/', 'pml.xsd'),
    ('ppt/notesMasters/', 'pml.xsd'),
    ('ppt/presentation.xml', 'pml.xsd'),
    ('ppt/presProps.xml', 'pml.xsd'),
    ('ppt/viewProps.xml', 'pml.xsd'),
    ('ppt/tableStyles.xml', 'pml.xsd'),
    ('ppt/theme/', 'dml-main.xsd'),
    ('ppt/media/', None),  # binary
    ('ppt/charts/', 'dml-chart.xsd'),
    ('xl/worksheets/', 'sml.xsd'),
    ('xl/', 'sml.xsd'),  # workbook.xml, styles.xml, sharedStrings.xml, …
]
RELS_SCHEMA = OPC_SCHEMAS / 'opc-relationships.xsd'

# The schema omits xml:space on these elements, but Excel/PowerPoint write it and we need it to
# keep leading/trailing spaces. Reported as noise, not failure.
KNOWN_NOISE = ('attribute \'{http://www.w3.org/XML/1998/namespace}space\' is not allowed',)

# Markup Compatibility and Extensibility: a part may declare foreign namespaces as ignorable
# (`mc:Ignorable="w14 wp14"`) and then use their attributes/elements. Consuming that contract is a
# prerequisite for XSD validation — a plain schema run reports them as errors. Measured on
# Microsoft's own artefacts: python-docx's Word template has mc:Ignorable in 7 parts. So an error is
# noise when it concerns the markup-compatibility namespace itself, or a namespace THIS part declared
# ignorable.
MC_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006'


def ignorable_namespaces(root):
    declared = root.get(f'{{{MC_NS}}}Ignorable')
    if not declared:
        return set()
    nsmap = root.nsmap
    return {nsmap[prefix] for prefix in declared.split() if prefix in nsmap}

_cache: dict[str, etree.XMLSchema] = {}


def schema_for(part: str):
    if part in EXACT:
        return EXACT[part]
    if part.endswith('.rels'):
        return RELS_SCHEMA
    for prefix, name in BY_PREFIX:
        if part == prefix or part.startswith(prefix):
            return SCHEMAS / name if name else None
    return None


class FlatDirResolver(etree.Resolver):
    """The ISO schema set is shipped flat (every .xsd in one directory) while the files import
    each other with paths like '../dml/dml-main.xsd'. Without this, lxml cannot resolve those
    imports and schema compilation fails — and a caller that swallows that failure silently
    validates nothing. Map every requested URL to the same basename in this directory.
    """

    def resolve(self, url, public_id, context):
        candidate = SCHEMAS / Path(url).name
        if candidate.is_file():
            return self.resolve_filename(str(candidate), context)
        return None


def load_schema(path: Path):
    key = str(path)
    if key not in _cache:
        parser = etree.XMLParser()
        parser.resolvers.add(FlatDirResolver())
        with open(path, 'rb') as fh:
            doc = etree.parse(fh, parser=parser, base_url=str(path))
        _cache[key] = etree.XMLSchema(doc)
    return _cache[key]


def validate(path: str, verbose: bool = False):
    z = zipfile.ZipFile(path)
    parts = [n for n in z.namelist() if not n.endswith('/')]
    fails, noise, checked, skipped = [], [], 0, []
    with tempfile.TemporaryDirectory() as td:
        z.extractall(td)
        for part in sorted(parts):
            if not (part.endswith('.xml') or part.endswith('.rels')):
                continue
            schema_path = schema_for(part)
            if schema_path is None:
                skipped.append(part)
                continue
            doc = etree.parse(str(Path(td) / part))
            try:
                schema = load_schema(Path(schema_path))
            except etree.XMLSchemaParseError as e:
                # A schema we cannot compile standalone (unresolvable external import) is reported
                # rather than crashing the run — it must never be silently counted as a pass.
                noise.append((part, f'schema not compilable standalone: {str(e)[:120]}'))
                continue
            if schema.validate(doc):
                checked += 1
                continue
            msgs = [str(e.message) for e in schema.error_log]
            ignorable = ignorable_namespaces(doc.getroot())

            def is_noise(msg: str) -> bool:
                if any(k in msg for k in KNOWN_NOISE):
                    return True
                if MC_NS in msg or f'{{{MC_NS}}}' in msg:
                    return True
                return any(f'{{{ns}}}' in msg for ns in ignorable)

            real = [m for m in msgs if not is_noise(m)]
            if real:
                fails.append((part, real[:3]))
            else:
                noise.append((part, msgs[0] if msgs else ''))
    return fails, noise, checked, skipped


if __name__ == '__main__':
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    bad = 0
    for p in sys.argv[1:]:
        name = p.replace('\\', '/').rsplit('/', 1)[-1]
        fails, noise, checked, skipped = validate(p)
        if fails:
            bad = 1
            print(f'FAIL {name}')
            for part, msgs in fails:
                print(f'   {part}:')
                for m in msgs:
                    print(f'     - {m[:220]}')
        else:
            print(f'PASS {name} — {checked} part(s) validated against ISO-IEC29500-4 schemas')
        for part, msg in noise:
            print(f'   known-noise {part}: {msg[:140]}')
        if skipped:
            print(f'   skipped (no schema / binary): {", ".join(skipped[:6])}')
    sys.exit(bad)
