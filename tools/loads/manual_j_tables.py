"""Turn the printed tables of ACCA Manual J (2016, v2.50) into typed private data files, and prove each number.

    uv run --with pymupdf==2.3 tools/loads/manual_j_tables.py build     read the PDF, write the files
    uv run --with pymupdf==2.3 tools/loads/manual_j_tables.py check     prove the files against the PDF and physics
    uv run --with pymupdf==2.3 tools/loads/manual_j_tables.py engine    write the one file the engine reads

Options: --book <folder> holding book/ and tables/ (default: .private/loads/manual-j in the main checkout) and, for
`check` and `engine`, --files <folder> to use another copy of the files. Each command takes a few seconds.

The source is `book/Normative Part 4 Tables.pdf`. Its tables are drawn with ruled lines, so a word belongs to the
cell whose lines surround it. A value takes its column from the headings above it and its row from the label beside
it. A merged cell applies to every row it spans. A heading carries over a page break until the next heading.

Files go to tables/, which git ignores: this repo is public, so no Manual J value may appear in this script, in a
test or in a commit message. `CORRECTIONS` holds the misprinted labels the parser cannot work without, and
`MISSING_POINTS` the two numbers printed without their decimal point. Each one is repeated in the file it affects,
under `corrections`.

Every file has `table`, `title`, `pages`, `units`, `text` (notes and equations printed with the table), `corrections`
and `suspect`. Values are as printed, even where a rule shows that the print is wrong: `suspect` names those places.
A printed `~` is null. A value array matches its axis list by position.

`check` fails unless all of these hold:
  rebuild      the files equal a fresh reading of the PDF
  coverage     every numeric cell in a ruled table is a value, an axis or a label, or has a reason in SKIPPED,
               and every value taken from the print is in its file
  complete     no array has a gap or the wrong length, and nulls match the printed `~` and BLANKS
  physics      the rules in `physics` hold, except at the places in SUSPECT
  second copy  every table the national lab's program also carries has the same values
               (hvac_sizing.rb in ~/.cache/pe-loads, fetched by lab.py)

`engine` checks the files against the lab's copy, then keeps what the engine looks up, in the shape of
ts/products/loads/domain/src/tables.ts. Every printed cooling difference is one base value plus a shift for the design
conditions, so `engine` stops if a row breaks that rule by more than a rounding digit, and writes only the base. The
hourly sun, shade-line and temperature tables (Appendix 11) are missing from the book we have, so they come from the
lab's program. The result goes to .private/fixtures/loads/tables.json, where the engine's tests look for it.
"""

import argparse, ast, json, math, re, subprocess, sys
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

PDF = 'book/Normative Part 4 Tables.pdf'
LAB = '.cache/pe-loads/OpenStudio-HPXML-81ec1b861/HPXMLtoOpenStudio/resources/hvac_sizing.rb'
PAGES = 417
PAGE_BOTTOM = 612

CORRECTIONS = [
    (138, 'Maul', 'Maui'), (67, 'Wisconson', 'Wisconsin'), (79, 'New Foundland and Labrador', 'Newfoundland and Labrador'),
    (113, '-', '~'), (146, '1 D-h', '1D-h'),
    (152, '8B-20-6', '8E-20-6'),
    (155, '9Bc-2cw', '9B-2cw'),
    (155, '9B-3w', '9B-3cw'),
    (158, '1 E-r', '1E-r'),
    (179, '12B-6S w/m', '12B-6s w/m'), (183, '13DA-0oc w/m 13DA-', '13DA-0oc w/m'), (183, '0fc w/m', '13DA-0fc w/m'),
    (186, '14B-', '14B-4.5b'), (186, '4.5b', ''), (192, '15B0-0-X', '15B0-0-x'),
    (202, '16B-56', '16C-56'), (202, '16C-44', '16D-44'), (202, '16C-50', '16D-50'),
    (216, '19B-30S p/r', '19B-30s p/r'), (216, '19B-38S p/r', '19B-38s p/r'), (217, '6O', '60'),
    (222, 'Any', 'Any floor cover'), (223, 'cover', 'Any floor cover'),
    (261, '1', '95'), (314, '10', '0'),
    (302, '0.12 / 024', '0.12 / 0.24'), (308, '0.06 / 0 06', '0.06 / 0.06'), (336, '—10', '-10'),
    (347, '0.24 10.47', '0.24 / 0.47'), (375, '0.24 / 047', '0.24 / 0.47'), (402, '0.12 / 024', '0.12 / 0.24'),
]
MISSING_POINTS = [(145, r'0\d\d'), (301, r'1 \d\d')]
SKIPPED = [
    *[(page, 'return) =', 'a sentence that names the leakage classes and ends with a number alone on its line')
      for page in (291, 300, 327, 336, 345, 398, 403)],
]
BLANKS = [
    ('1a', 1, 'Rimouski, page 91: no elevation is printed'),
    ('2a', 2, 'the curb and shaft of the window row of the basis U-values are blank'),
    ('3', 2, 'the same row, printed again'),
    ('13', 72, 'a dash or a blank cell'),
]
SUSPECT = [
    ('1a', 'Five Finger Island, Alaska, page 5', 'grains'),
    ('1a', 'Buzzards Bay, Massachusetts, page 32', 'grains'),
    ('1a', 'Passage Island (Isle Royale), Michigan, page 35', 'grains'),
    ('1a', 'Rock Of Ages (Isle Royale), Michigan, page 35', 'grains'),
    ('1a', 'Isle of Shoals (Odiome Point), New Hampshire, page 43', 'grains'),
    ('1a', 'Galloo Island, New York, page 46', 'grains'),
    ('1a', 'St. Jean, Quebec, page 91', 'grains'),
    ('1b', 'Arcata AP, California, page 107', 'order'),
    ('1b', 'Bishop AP, California, page 108', 'order'),
    ('1b', 'Bishop AP, California, page 108', 'grains'),
    ('2a', 'every insulated light shaft, against the R-6 shaft U-value in 2B-3', 'skylight'),
    ('2a', '2B page 147', 'frame'),
    ('2a', '3B page 147', 'frame'),
    ('2a', '8Ar-3 page 149 wood curb', 'skylight'),
    ('2a', '8D-2 page 152 panel U-value', 'skylight'),
    ('2a', '8D-3 page 152 panel U-value', 'skylight'),
    ('2a', '9A-3mm page 155 metal curb', 'skylight'),
    ('4a', '15A-6sffc-x page 188', 'depth'),
    ('4a', '15A-8sfoc-x page 188', 'depth'),
    ('4a', '15B0-8sf-x page 192', 'depth'),
    ('4a', '15B0-10sf-x page 192', 'depth'),
    ('4a', '15B0-15sf-x page 192', 'depth'),
    ('4a', '15B0-20sf-x page 192', 'depth'),
    ('4a', '15C0-20sf-x page 195', 'depth'),
    ('4a', '15C11-0w-x page 196', 'depth'),
    ('4a', '15A-15s3oc-x page 188', 'insulation'),
    ('4a', '15A-8sfoc-x page 188', 'insulation'),
    ('4a', '15B0-8sf-x page 192', 'insulation'),
    ('4a', '15C21-0w-x page 196', 'insulation'),
    ('4a', '19A-5p page 214 cooling insulation text', 'label'),
    ('4a', '19A-5r page 214 cooling insulation text', 'label'),
    ('4a', '19A-7p page 214 cooling insulation text', 'label'),
    ('4a', '19A-7r page 214 cooling insulation text', 'label'),
    ('4a', '19A-9p page 214 cooling insulation text', 'label'),
    ('4a', '19A-9r page 214 cooling insulation text', 'label'),
    ('4a', '19B-2sp page 215 ptdh column 85', 'share'),
    ('4a', '19C-2sp page 218 ptdh column 25', 'share'),
    ('4a', '19D-21vr page 224 ptdh column 55', 'share'),
    ('4a', '22C-15pl page 228', 'insulation'),
    ('4b', 'group D Wall column 15M', 'cltd'),
    ('7', '7C-AE latent down column 1500', 'monotonic'),
    ('7', '7D-R heatLoss along row 40', 'monotonic'),
    ('7', '7D-R latent along row 20', 'monotonic'),
    ('7', '7D-T latent down column 1000', 'monotonic'),
    ('7', '7F-T latent along row 70', 'monotonic'),
    ('7', '7D-AE sensible along row 85', 'monotonic'),
    ('7', '7J-2 latent along row 40', 'monotonic'),
    ('7', '7L heatLossLeakage down column R4', 'monotonic'),
    ('7', '7L latentLeakage', 'monotonic'),
    ('7', '7L heatLossInsulation', 'monotonic'),
    ('7', '7O-1 heatLoss along row 40', 'monotonic'),
    ('7', '7O-1 sensible along row 85', 'monotonic'),
    ('7', '7O-1 sensible along row 95', 'monotonic'),
    ('7', '7O-2 heatLoss along row 40', 'monotonic'),
    ('7', '7O-2 sensible along row 85', 'monotonic'),
    ('7', '7O-2 sensible along row 90', 'monotonic'),
    ('7', '7O-3 heatLoss along row 40', 'monotonic'),
    ('7', '7O-3 sensible along row 85', 'monotonic'),
    ('7', '7O-3 sensible along row 90', 'monotonic'),
    ('7', '7O-4 heatLoss along row 40', 'monotonic'),
    ('7', '7O-4 sensible along row 85', 'monotonic'),
    ('7', '7P-1 sensibleLeakage down column R4', 'monotonic'),
    ('12', 'indoorAt75F row 60 at 3000 ft', 'moisture'),
    ('12', 'indoorAt75F down the columns', 'monotonic'),
    ('1a', 'Rimouski, Quebec, page 91', 'no elevation is printed'),
    ('2a', 'iscOptions 1F and 1G, page 157', 'the U-value list names the same windows 1F-O and 1F-F'),
    ('2a', 'iscOptions 5A, 5B and 7A, page 159', 'the option is printed only in the first frame column'),
    ('3', '3A, 3B and 3C, page 165', 'the print has the titles but no tables'),
    ('5c', 'casement window with weatherstrip, page 245', 'the leaky value looks ten times too large'),
    ('4a', 'radiant floors of construction 19 with blanket insulation', 'heating and cooling tables print different U-values'),
]


def fail(message):
    sys.exit(f'error: {message}')


def tidy(text):
    text = re.sub(r'(\d) ?/ ?(\d+)(?= ?("|inch|Inch|Stories))', r'\1/\2', text)
    return re.sub(r'\s+', ' ', text).strip()


class Line:
    def __init__(self, words):
        words = sorted(words)
        self.text = tidy(' '.join(w[4] for w in words))
        tallest = max(w[3] - w[1] for w in words)
        body = [w for w in words if w[3] - w[1] >= tallest - 1]
        self.y = sum((w[1] + w[3]) / 2 for w in body) / len(body)
        self.x0, self.x1 = words[0][0], max(w[2] for w in words)
        self.use = None


class Cell:
    def __init__(self, page, bounds, words):
        self.page = page
        self.x0, self.x1, self.y0, self.y1 = bounds
        self.lines = group_lines(words)

    @property
    def text(self):
        return ' '.join(line.text for line in self.lines)

    def mark(self, use):
        for line in self.lines:
            line.use = use

    def covers(self, x):
        return self.x0 - 1 <= x <= self.x1 + 1


def group_lines(words):
    groups = []
    for word in sorted(words, key=lambda w: w[1] - w[3]):
        y = (word[1] + word[3]) / 2
        near = min(groups, key=lambda g: abs(g[0] - y), default=None)
        if near and abs(near[0] - y) < 5.5:
            near[1].append(word)
        else:
            groups.append((y, [word]))
    return [Line(group) for _, group in sorted(groups, key=lambda g: g[0])]


def read_page(source):
    import pymupdf
    path, number = source
    page = pymupdf.open(path)[number - 1]
    vertical, horizontal = [], []
    for drawing in page.get_drawings():
        for item in drawing['items']:
            if item[0] != 're':
                continue
            box = item[1]
            if box.width <= 1.6 and box.height >= 3:
                vertical.append((box.x0, box.y0 - 1, box.y1 + 1))
            elif box.height <= 1.6 and box.width >= 3:
                horizontal.append((box.y0, box.x0 - 1, box.x1 + 1))
    inside, outside = {}, []
    for word in page.get_text('words'):
        x, y = (word[0] + word[2]) / 2, (word[1] + word[3]) / 2
        across = [e[0] for e in vertical if e[1] <= y <= e[2]]
        along = [e[0] for e in horizontal if e[1] <= x <= e[2]]
        left = max((e for e in across if e <= x), default=None)
        right = min((e for e in across if e > x), default=None)
        if left is None or right is None:
            outside.append(word)
            continue
        top = max((e for e in along if e <= y), default=0)
        bottom = min((e for e in along if e > y), default=PAGE_BOTTOM)
        inside.setdefault((left, right, top, bottom), []).append(word)
    cells = sorted((Cell(number, k, w) for k, w in inside.items()), key=lambda c: (c.y0, c.x0))
    return cells, group_lines(outside)


class Book:
    def __init__(self, folder):
        path = folder / PDF
        if not path.exists():
            fail(f'{path} is missing')
        with ProcessPoolExecutor() as pool:
            sources = [(path, n) for n in range(1, PAGES + 1)]
            pages = list(pool.map(read_page, sources, chunksize=8))
        self.cells = {n: cells for n, (cells, _) in enumerate(pages, 1)}
        self.loose = {n: loose for n, (_, loose) in enumerate(pages, 1)}
        self.corrected = []
        for page, printed, right in CORRECTIONS:
            lines = [l for c in self.cells[page] for l in c.lines] + self.loose[page]
            line = next((l for l in lines if l.text == printed), None) or next(
                (l for l in lines if l.text.startswith(printed + ' ')), None)
            if not line:
                fail(f'page {page}: the label to correct is not there: {printed}')
            line.text = right + line.text[len(printed):]
            for cell in self.cells[page]:
                cell.lines = [l for l in cell.lines if l.text]
            self.corrected.append({'page': page, 'printed': printed, 'corrected': right})
        for page, pattern in MISSING_POINTS:
            [line] = [l for c in self.cells[page] for l in c.lines if re.fullmatch(pattern, l.text)]
            right = re.sub(r'^(\d) ?', r'\1.', line.text)
            self.corrected.append({'page': page, 'printed': line.text, 'corrected': right})
            line.text = right

    def between(self, start, end):
        """Cells from (page, y) up to (page, y), in reading order."""
        return [c for n in range(start[0], end[0] + 1) for c in self.cells[n] if start <= (n, c.y0) < end]

    def loose_between(self, start, end):
        return [(n, l) for n in range(start[0], end[0] + 1) for l in self.loose[n] if start <= (n, l.y) < end]

    def at(self, page, x, y):
        """The cell that covers a point. A cell cut by a page break still covers the top of the next page."""
        column = [c for c in self.cells[page] if c.covers(x) and c.y0 <= y + 1]
        if column:
            last = max(column, key=lambda c: c.y0)
            return last if y <= last.y1 + 1 else None
        above = [c for c in self.cells.get(page - 1, []) if c.covers(x)]
        last = max(above, key=lambda c: c.y0, default=None)
        return last if last and last.y1 >= PAGE_BOTTOM else None

    def rest(self, start, end):
        """Everything not yet used, as text. Bare numbers are left behind, so that `check` reports them."""
        cells = [c for c in self.between(start, end) if not any(l.use or is_number(l.text) for l in c.lines)]
        for n in range(start[0], end[0] + 1):
            self.loose[n] = [l for l in self.loose[n] if not l.use]
        return self.text(start, end, cells)

    def text(self, start, end, cells=()):
        """Loose lines and the given cells as paragraphs, in reading order."""
        blocks = [(c.page, c.y0, c.x0, c.lines) for c in cells]
        blocks += [(n, l.y, l.x0, [l]) for n, l in self.loose_between(start, end)]
        paragraphs, last = [], None
        for page, _, _, lines in sorted(blocks, key=lambda b: b[:3]):
            loose = len(lines) == 1 and lines[0] in self.loose[page]
            for i, line in enumerate(lines):
                line.use = 'text'
                near = last and last[0] == page and 0 < line.y - last[1] < 16 if loose else i > 0
                if near and not re.match(r'(\d+|[a-z])\) ', line.text):
                    paragraphs[-1]['text'] += ' ' + line.text
                else:
                    paragraphs.append({'page': page, 'text': line.text})
                last = (page, line.y) if loose else None
        return paragraphs


def number(text):
    text = text.replace(',', '')
    if text == '~':
        return None
    value = float(text)
    return int(value) if '.' not in text else value


def is_number(text):
    return bool(re.fullmatch(r'-?[\d,]*\.?\d+|~', text))


def value(cell):
    cell.mark('value')
    if not is_number(cell.text):
        fail(f'page {cell.page}: not a number: {cell.text}')
    return number(cell.text)


def rows_of(cells):
    rows = {}
    for cell in cells:
        rows.setdefault((cell.page, round(cell.y0)), []).append(cell)
    return [sorted(row, key=lambda c: c.x0) for _, row in sorted(rows.items())]


DUCT_SECTIONS = [
    (r'Base Case Heat Loss Factor', 'heatLoss', 'outdoorF'),
    (r'Leakage Correction \(LCF\) for Heat', 'heatLossLeakage', 'leakage'),
    (r'Base Case Sensible', 'sensible', 'outdoorF'),
    (r'Leakage Correction \(LCF\) for Sensible', 'sensibleLeakage', 'leakage'),
    (r'Base Case Latent', 'latent', 'grains'), (r'Leakage Correction \(LCF\) for Latent', 'latentLeakage', 'leakage'),
    (r'Default Duct (Wall )?Surface Area', 'defaultArea', None), (r'Surface Area Factors', 'surfaceFactors', 'leakage'),
    (r'Surface Area Adjustment .* for Heat Loss', 'storyFactors', None),
    (r'Surface Area Adjustment .* for Latent', 'latentStoryFactors', None),
]
DUCT_COLUMNS = {'heatLoss': 'floorArea', 'sensible': 'floorArea', 'latent': 'floorArea', 'defaultArea': 'floorArea',
                'surfaceFactors': 'side', 'latentLeakage': 'insulation', 'storyFactors': 'stories',
                'latentStoryFactors': 'stories'}


def duct_tables(book):
    starts = [(c.page, c.y0, c) for n in range(253, 408) for c in book.cells[n] if re.match(r'Table 7 ?[A-P]', c.text)]
    end = next((407, l.y) for l in book.loose[407] if l.text == 'Table 7')
    variants = []
    for (page, y, title), after in zip(starts, [s[:2] for s in starts[1:]] + [end]):
        cells = book.between((page, y), after)
        variants.append(duct_variant(book, cells, (page, y), after))
    head = (253, 170)
    index = [c for c in book.between(head, starts[0][:2])]
    return {
        'title': 'Duct load factors', 'pages': [253, 409],
        'units': {'outdoorF': 'F', 'floorArea': 'ft2', 'grains': 'gr/lb', 'latent': 'Btu/h',
                  'heatLoss': 'fraction of the load', 'sensible': 'fraction of the load', 'defaultArea': 'ft2',
                  'leakage': 'cfm per ft2 of duct surface, supply / return'},
        'variants': variants, 'text': book.text(head, starts[0][:2], index) + book.text(end, (409, 425)),
    }


def duct_variant(book, cells, start, end):
    section, table, notes = None, {}, []
    title = cells[0]
    title.mark('label')
    head = {'id': None, 'title': title.text, 'pages': [start[0], cells[-1].page]}
    for row in rows_of(cells[1:]):
        first, numeric = row[0], all(is_number(c.text) for c in row)
        named = next((entry for entry in DUCT_SECTIONS if re.match(entry[0], first.text)), None)
        rows_name = section and next((s[2] for s in DUCT_SECTIONS if s[1] == section), None)
        columns_name = DUCT_COLUMNS.get(section, 'insulation')
        if len(row) == 1 and named:
            section = named[1]
            table[section] = {'heading': first.text, **({named[2]: []} if named[2] else {}), 'values': []}
            first.mark('label')
        elif re.match(r'R-Value Correction', first.text):
            section = 'heatLossInsulation' if 'Heat' in first.text else 'sensibleInsulation'
            table[section] = {'heading': first.text, 'insulation': [axis(c) for c in row[1:]], 'values': []}
            first.mark('label')
        elif re.fullmatch(r'7[A-P](-?[A-Z0-9]+)?', first.text) and not head['id']:
            head['id'] = first.text
            notes += row
        elif section and rows_name and len(row) > 1 and is_axis(first.text) and columns_name in table[section]:
            table[section][rows_name].append(axis(first))
            table[section]['values'].append([value(c) for c in row[1:]])
        elif section and columns_name in table[section] and numeric:
            table[section]['values'].append([value(c) for c in row])
        elif section and len(row) > 1 and is_header(section, row):
            table[section][columns_name] = [axis(c) for c in row if c.text != 'Leakage']
        elif first.text in ('Table 1 OAT', 'Table 1 Grains', 'Supply', 'Vertical Rise or Drop', 'Floor Area Look-Up Value'):
            for cell in row:
                cell.mark('label')
        else:
            notes += row
    return {**head, **{name: finish_duct_section(name, part) for name, part in table.items() if part['values']},
            'text': book.text(start, end, notes)}


def is_header(section, row):
    if DUCT_COLUMNS.get(section) == 'floorArea':
        return bool(re.fullmatch(r'\d,\d{3}( SqFt)?', row[0].text))
    return row[0].text == 'Leakage' or 'Stories' in row[0].text


def finish_duct_section(name, part):
    values = part['values']
    if name == 'defaultArea':
        areas = [int(re.sub(r'\D', '', a)) for a in part['floorArea']]
        return {'heading': part['heading'], 'floorArea': areas, 'supply': values[0][::2], 'return': values[0][1::2]}
    if name == 'surfaceFactors':
        ks, kr = zip(*values)
        return {'heading': part['heading'], 'leakage': part['leakage'], 'supply': list(ks), 'return': list(kr)}
    if name == 'latentLeakage':
        return {'heading': part['heading'], 'leakage': part['leakage'], 'values': [v for [v] in values]}
    if name.endswith(('Insulation', 'oryFactors')):
        part['values'] = values[0]
    return part


def is_axis(text):
    return bool(re.fullmatch(r'-?\d+', text)) or bool(re.fullmatch(r'0?\.\d+ ?/ ?0?\.\d+', text))


def axis(cell):
    cell.mark('axis')
    return number(cell.text) if is_number(cell.text) else re.sub(r'(?<=\d) ?/ ?(?=0?\.)', ' / ', cell.text)


def matrix(book, cells):
    """Rows of cells on a full grid. A merged cell appears in every place it covers."""
    xs, ys = [], []
    for x in sorted(c.x0 for c in cells):
        if not xs or x - xs[-1] > 4:
            xs.append(x)
    for page, y in sorted((c.page, c.y0) for c in cells):
        if not ys or page != ys[-1][0] or y - ys[-1][1] > 4:
            ys.append((page, y))
    return [[book.at(page, x + 5, y + 5) for x in xs] for page, y in ys]


def content(cell, use='value'):
    if cell is None:
        return None
    cell.mark(use)
    text = re.sub(r'^\+ (?=[\d,]+$)|(?<=\d)°$', '', cell.text)
    return number(text) if is_number(text) else text


def plain(book, cells, head, keys, axis_name):
    """A small table: `head` heading rows, one label column per key, then values under one axis."""
    grid = matrix(book, cells)
    axis_cells = grid[head - 1][len(keys):]
    for row in grid[:head]:
        for cell in filter(None, row):
            cell.mark('axis')
    rows = []
    for row in grid[head:]:
        labels = {key: content(cell, 'label') for key, cell in zip(keys, row)}
        rows.append({**labels, 'values': [content(cell) for cell in row[len(keys):]]})
    return {axis_name: [content(c, 'axis') for c in axis_cells], 'rows': rows}


def find(book, pattern, first, last=None):
    for n in range(first, (last or first) + 1):
        for cell in book.cells[n]:
            if re.search(pattern, cell.text):
                return cell
    fail(f'page {first}: no cell matches {pattern}')


def block(book, top, bottom, left=0):
    """Cells below the cell `top` (or from a (page, y)) up to `bottom`, right of `left`."""
    start = top if isinstance(top, tuple) else (top.page, top.y1 - 2)
    end = bottom if isinstance(bottom, tuple) else (bottom.page, bottom.y0)
    return [c for c in book.between(start, end) if c.x0 >= left - 2]


STATION_FIELDS = ['elevationFt', 'latitudeN', 'heating99F', 'cooling1F', 'wetBulbF', 'grains55', 'grains50', 'grains45',
                  'dailyRange', 'degreeDayRatio']
STATION_UNITS = {'elevationFt': 'ft', 'latitudeN': 'degrees north', 'heating99F': '99% outdoor dry bulb, F',
                 'cooling1F': '1% outdoor dry bulb, F', 'wetBulbF': 'coincident wet bulb, F',
                 'grains55': 'design grains, gr/lb, indoors at 75 F and 55% RH', 'grains50': 'same at 50% RH',
                 'grains45': 'same at 45% RH', 'dailyRange': 'L, M or H, or a number of degrees F',
                 'degreeDayRatio': 'HDD65 / CDD50'}
STATION_BLANKS = [(91, 'Rimouski', 'elevationFt')]


def stations(book, title, start, end, notes_start):
    place, records = {'state': None, 'region': None}, []
    for page in range(start[0], end[0] + 1):
        cells = book.between((page, start[1] if page == start[0] else -1), (page, end[1] if page == end[0] else PAGE_BOTTOM))
        header = [c for c in cells if re.search(r'Cooling$|Outdoor Air$|Design Grains$', c.text)]
        ratio = next((c for c in cells if c.text.endswith('CDD 50 Ratio') or c.text == 'HDD65'), None)
        if header or ratio:
            top = min(c.y0 for c in header) if any(c.text == 'Cooling' for c in header) else 0
            bottom = ratio.y1 if ratio and 'Ratio' in ratio.text else PAGE_BOTTOM
            for cell in [c for c in cells if top - 1 <= c.y0 < bottom - 1]:
                cell.mark('axis')
                cells.remove(cell)
                if cell.x0 < 45 and cell.text != 'Location':
                    place = {'state': cell.text, 'region': None}
        columns = [[l for c in cells if abs(c.x0 - left) < 3 for l in c.lines] for left in station_columns(cells)]
        names = []
        for line in sorted((l for c in cells if c.x0 < 45 for l in c.lines), key=lambda l: l.y):
            if names and line.y - names[-1][-1].y < 16:
                names[-1].append(line)
            else:
                names.append([line])
        for lines in names:
            name = ' '.join(l.text for l in lines)
            found = [[l for l in column if any(abs(l.y - n.y) < 6 for n in lines)] for column in columns]
            for line in lines:
                line.use = 'label'
            if not any(found):
                place = {**place, 'region': name} if title == '1B' else {'state': name, 'region': None}
                continue
            record = {'name': name, **{k: v for k, v in place.items() if v}, 'page': page}
            for field, hits in zip(STATION_FIELDS, found):
                if len(hits) != 1 and (page, name, field) not in STATION_BLANKS:
                    fail(f'page {page}: {name} has {len(hits)} values for {field}')
                record[field] = station_value(hits[0]) if hits else None
            records.append(record)
    return {'pages': [notes_start[0], end[0]], 'units': STATION_UNITS, 'stations': records}


def station_columns(cells):
    lefts = sorted({round(c.x0) for c in cells if c.x0 > 100})
    return [x for i, x in enumerate(lefts) if i == 0 or x - lefts[i - 1] > 4]


def station_value(line):
    line.use = 'value'
    return line.text if line.text in 'LMH' else number(line.text)


def table_1a(book):
    top = find(book, r'^Alabama', 3)
    end = (94, next(l.y for l in book.loose[94] if l.text.startswith('Table 1B')))
    data = stations(book, '1A', (3, top.y0), end, (1, 0))
    head = [c for c in book.cells[3] if c.y0 < top.y0]
    for cell in head:
        cell.mark('axis')
    data['text'] = book.rest((1, 0), (3, 60))
    return {'title': 'Outdoor design conditions for the United States and Canada', **data}


def table_1b(book):
    begin = next(l.y for l in book.loose[94] if l.text.startswith('Table 1B'))
    head = find(book, r'^Arizona$', 96)
    end = (145, next(l.y for l in book.loose[145] if l.text.startswith('Table 2A')))
    data = stations(book, '1B', (96, head.y0), end, (94, 0))
    data['text'] = book.rest((94, begin - 1), (96, head.y0))
    return {'title': 'Micro climate data for Arizona, California, Hawaii and Nevada', **data}


def table_10(book):
    prints = []
    for page in (1, 95):
        rows = [r for r in rows_of(book.cells[page]) if r[0].text in ('Altitude (Ft)', 'ACF', 'Density Lb/CuFt')]
        title = next(c for c in book.cells[page] if c.text.startswith('Tables 10A'))
        title.mark('label')
        altitude, factor, density = [[content(c) for c in row][1:] for row in rows]
        prints.append({'page': page, 'altitudeFt': altitude, 'acf': factor, 'densityLbPerFt3': density})
    parts = {}
    for name, page, first in (('10A', 411, r'^Altitude \(Ft\)$'), ('10B', 412, r'^Altitude \(Ft\)$')):
        top = find(book, first, page)
        cells = [c for c in book.cells[page] if c.y0 >= top.y1 - 2 and len(c.lines) == 1]
        for cell in [c for c in book.cells[page] if abs(c.y0 - top.y0) < 3]:
            cell.mark('axis')
        rows = [r for r in rows_of(cells) if len(r) == 4]
        pairs = [(r[i], r[i + 1]) for i in (0, 2) for r in rows]
        parts[name] = {'page': page, 'altitudeFt': [0 if a.text == 'Sea Level' else number(a.text) for a, _ in pairs],
                       'values': [value(v) for _, v in pairs]}
        for a, _ in pairs:
            a.mark('axis')
    title = next(l.y for l in book.loose[411] if l.text.startswith('Table 10A and'))
    end = next(l.y for l in book.loose[412] if l.text.startswith('Table 11'))
    return {'title': 'Altitude correction factor and air density', 'pages': [411, 412],
            'units': {'10A': 'altitude correction factor', '10B': 'lb/ft3', 'altitudeFt': 'ft'},
            '10A': parts['10A'], '10B': parts['10B'], 'otherPrints': prints,
            'text': book.rest((411, title - 1), (412, end - 1))}


FRAMES = ('Metal No Break', 'Metal with Break', 'Wood, Wood with Metal Clad or Vinyl', 'Insulated Fiberglass')


def fenestration(book, start, end):
    """Walk Table 2A: headings set the columns, a numbered row holds values, anything else is a heading or text."""
    parents, columns, kind, heading, frame, curb, records = [], [], 'performance', None, None, None, {'performance': [], 'isc': []}
    for row in rows_of(book.between(start, end)):
        first = row[0]
        numbered = re.match(r'(\d{1,2}[A-G][a-z]?(?:-[\w.]+)*) (?!—)(.+)', first.text)
        if any(c.text in FRAMES or re.match(r'(Metal|Wood) Curb No|Curb R-6', c.text) for c in row):
            parents = [c for c in row if c.x0 > 300]
            columns = [(c, 'iscOption') for c in parents] if kind == 'isc' else []
            for cell in parents:
                cell.mark('axis')
        elif re.search(r'^(U|U eff|U-Value)$', row[-2].text if len(row) > 1 else ''):
            if first.x0 < 45:
                heading, frame, curb = first.text, None, None
            columns = [(next((p for p in parents if p.covers((c.x0 + c.x1) / 2)), None), c) for c in row if c.x0 > 300]
            for cell in row:
                cell.mark('axis')
        elif 'U-Value' in [c.text for c in row]:
            heading, frame, curb = first.text, None, None
            parents, columns = [], [(None, c) for c in row[1:]]
            for cell in row:
                cell.mark('axis')
        elif numbered and first.x0 < 45:
            place = {'heading': heading, 'group': frame, 'curb': curb}
            records[kind] += fenestration_row(book, first, numbered, columns, place)
        elif first.x0 < 45 and re.match(r'Number \d+ —', first.text):
            heading, frame, curb = first.text, None, None
            for cell in row:
                cell.mark('label')
        elif first.x0 < 45 and len(row) == 1 and re.search(r'\((c|h|r)\)$|^Rated Glass$', first.text):
            frame = first.text
            first.mark('label')
        elif first.x0 < 45 and re.search(r'^(\d[A-G]\S* — .*|)(Small Curb|Large Curb|Curb and Light Shaft)$', first.text):
            *names, curb = [l.text for l in first.lines]
            frame = ' '.join(names) or frame
            first.mark('label')
        elif re.match(r'Default ISC Ratios', first.text):
            kind = 'isc'
        elif re.match(r'Default U-value and SHGC', first.text):
            kind = 'performance'
            title = re.search(r'Number \d+ .*', first.text)
            heading = title.group(0) if title else heading
    return records


def fenestration_row(book, first, numbered, columns, place):
    """One record per printed line of values: some rows list five coatings under one name."""
    coatings = [l for l in first.lines if re.search(r'\d[A-G]-\d\) \d', l.text)]
    lines = coatings or first.lines[:1]
    first.mark('label')
    records = []
    for i, line in enumerate(lines):
        name, label = numbered.group(1), re.sub(r' \d[A-G]-\d\) \d.*', '', numbered.group(2))
        if coatings:
            name, coating = re.search(r'(\d[A-G]-\d)\) (.+)', line.text).groups()
            label = f'{label}, {coating}'
        assembly = re.search(r' \(U = ([\d.]+)\)$', label)
        record = {'number': name, 'description': label.replace(assembly.group(0), '') if assembly else label,
                  **{k: v for k, v in place.items() if v}, 'page': first.page}
        if assembly:
            record['panelU'] = number(assembly.group(1))
        for parent, leaf in columns:
            cell = book.at(first.page, (leaf.x0 + leaf.x1) / 2 if leaf != 'iscOption' else (parent.x0 + parent.x1) / 2,
                           first.y0 + 5 if not coatings else line.y)
            if cell is None or cell.page != first.page and cell.page != first.page - 1:
                continue
            field = 'iscOption' if leaf == 'iscOption' else {'U': 'u', 'U eff': 'uEff', 'SHGC': 'shgc',
                                                           'U-Value': 'u', 'Notes': 'note'}[leaf.text]
            if is_number(cell.text) or len(cell.lines) == len(coatings) > 1:
                printed = pick(cell, i, len(lines), line.y)
                printed.use = 'value'
                target = record.setdefault('columns', {}).setdefault(parent.text, {}) if parent else record
                target[field] = number(printed.text)
            elif not (cell.lines[0].use or '').startswith('axis'):
                cell.mark('text')
                record['note'] = cell.text
        records.append(record)
    return records


def pick(cell, i, n, y):
    """The line of a cell that belongs to line i of n in the row's label."""
    lines = cell.lines
    if n % len(lines) == 0:
        return lines[i * len(lines) // n]
    line = min(lines, key=lambda l: abs(l.y - y))
    if abs(line.y - y) > 8:
        fail(f'page {cell.page}: no value beside the label at {round(y)}: {cell.text}')
    return line


def table_2a(book):
    start = (145, next(l.y for l in book.loose[145] if l.text.startswith('Table 2A')) - 1)
    notes = (160, next(l.y for l in book.loose[160] if l.text == 'Table 2A Notes') - 1)
    end = (162, next(l.y for l in book.loose[162] if l.text.startswith('Table 2B')) - 1)
    records = fenestration(book, start, notes)
    top = find(book, r'^Sash Construction$', 160)
    panels = plain(book, [c for c in block(book, (160, top.y0), (160, 600)) if c.y0 >= top.y0 - 1], 2, ['sash'], 'glazing')
    glazings = [c.text for c in book.cells[160] if abs(c.y0 - top.y0) < 2][1:]
    panels['glazing'] = [glazings[0], glazings[1], *[f'{glazings[2]}, {e}' for e in panels['glazing'][2:5]], glazings[3]]
    basis = plain(book, block(book, find(book, r'^Default U-values Used for Generic', 162), (162, 440)), 1,
                  ['fenestration', 'sash', 'curb', 'shaft'], 'panes')
    return {'title': 'Default performance values for generic fenestration', 'pages': [145, 162],
            'units': {'u': 'Btu/h ft2 F', 'uEff': 'Btu/h ft2 F for panel, curb and shaft, per ft2 of panel or opening',
                      'panelU': 'Btu/h ft2 F for the glazing panel alone', 'shgc': 'fraction',
                      'iscOption': 'row number in Table 3D-4'},
            'records': records['performance'], 'iscOptions': records['isc'],
            'panelU': panels, 'coolingHtmBasisU': basis, 'text': book.rest(start, end)}


def table_2b(book):
    start = (162, next(l.y for l in book.loose[162] if l.text.startswith('Table 2B')) - 1)
    end = (165, next(l.y for l in book.loose[165] if l.text == 'Table 3A') - 1)
    curbs = [c for c in book.between((163, 470), (164, 74)) if c.x0 > 550]
    ratios = [c for c in book.between((164, 74), (164, 165)) if c.x0 > 550]
    walls = plain(book, curbs, 2, ['wall'], 'component')
    title = find(book, r'^Default Area Ratios$', 164)
    title.mark('label')
    areas = [{'part': content(row[0], 'label'), 'ratio': content(row[1])} for row in rows_of(ratios[1:])]
    size = plain(book, book.between((164, 220), (164, 398)), 3, ['curbHeightIn'], 'roughOpeningFt2')
    return {'title': 'Heat loss for generic and rated fenestration', 'pages': [162, 165],
            'units': {'u': 'Btu/h ft2 F', 'shadingCoefficient': 'fraction', 'roughOpeningFt2': 'ft2', 'curbHeightIn': 'in'},
            '2B-3': {'defaultU': walls, 'defaultAreaRatios': areas}, '2B-4': size,
            '2B-5': glass_block(book, (164, 480), (165, 237), 385), 'text': book.rest(start, end)}


def glass_block(book, start, end, left):
    cells = [c for c in book.between(start, end) if c.x0 >= left - 10]
    table = plain(book, cells, 1, ['topology', 'partition', 'coating'], 'columns')
    return {'columns': ['u', 'shadingCoefficient'], 'printedColumns': table['columns'], 'rows': table['rows']}


def table_3(book):
    def line_y(page, text):
        return (page, next(l.y for l in book.loose[page] if l.text.startswith(text)) - 1)
    absent = [{'id': i, 'page': 165, 'reason': 'informative; the supplied book prints the title but no table'}
              for i in ('3A', '3B', '3C')]
    psf = plain(book, book.between((167, 288), (167, 470)), 2, ['exposure'], 'latitudeN')
    clf = plain(book, book.between((167, 548), (168, 190)), 2, ['exposure'], 'panes')
    clf = {'columns': ['noInternalShade', 'withInternalShade'], 'printedColumns': clf['panes'], 'rows': clf['rows']}
    isc_cells = book.between((168, 268), (169, 76))
    isc = plain(book, isc_cells, 2, ['option', 'shgc'], 'shade')
    shades = [c.text for c in isc_cells if abs(c.y0 - isc_cells[0].y0) < 2][2:]
    isc['device'] = [shades[i // 3] for i in range(9)]
    for row in isc['rows']:
        option, row['glazing'] = re.fullmatch(r'(\d+)\) (.+)', row['option']).groups()
        row['option'] = int(option)
    slm = plain(book, book.between((172, 33), (172, 142)), 2, ['exposure'], 'latitudeN')
    ground = plain(book, [c for c in book.between((172, 305), (172, 495)) if c.x0 > 420], 1, ['surface'], 'columns')
    ground['columns'] = ['reflectance', 'htmCorrection']
    screens = plain(book, book.between((173, 60), (173, 240)), 1, ['slatAngleDeg'], 'screen')
    basis = plain(book, [c for c in block(book, find(book, r'^Default U-Values for MJ8', 174), (174, 560))], 1,
                  ['fenestration', 'sash', 'curb', 'shaft'], 'panes')
    return {'title': 'Cooling HTM for windows, glass doors and skylights', 'pages': [165, 176], 'absent': absent,
            'units': {'psf': 'Btu/h ft2', 'clfAvg': 'fraction', 'isc': 'fraction', 'slm': 'ft of shade per ft of overhang',
                      'shadingCoefficient': 'fraction', 'htmCorrection': 'Btu/h ft2', 'latitudeN': 'degrees north'},
            '3D-2': psf, '3D-3': clf, '3D-4': isc, '3D-5': glass_block(book, (169, 376), (170, 100), 385),
            '3E-1': slm, '3E-2': ground, '3E-3': screens, 'mj8AeBasisU': basis,
            'text': book.rest(line_y(165, 'Table 3A'), line_y(176, 'Table 4A'))}


HEADINGS = [
    (r'(Construction )?Number( Passive Floor)?$', 'number'), (r'Number Radiant Floor', 'radiantNumber'),
    (r'Description of', 'description'), (r'(Deck|Floor) Construction', 'description'),
    (r'Construction Notes', 'notes'),
    (r'Insulation R-Values?( and Coverage)?$|R-Value$|Average Matrix R-Value|Floor Insulation', 'insulation'),
    (r'Primary Attribute', 'attribute'), (r'Insulation$', 'material'), (r'Insulation Below Floor', 'underSlab'),
    (r'Insulation Arrangement', 'notes'), (r'Depth$', 'coverage'), (r'Type of', 'stud'), (r'Block Core', 'core'),
    (r'Exterior Finish', 'finish'), (r'Floor Cover', 'cover'), (r'Soil Condition', 'soil'),
    (r'Width of Shortest', 'shortestSideFt'), (r'Group', 'group'), (r'F-Value', 'f'),
    (r'(Floor |Effective )?U-Value$|U$|U-Value for Unfinished', 'u'),
    (r'U-Value with Wood', 'uWood'), (r'U-Value with Metal', 'uMetal'),
    (r'U-Value with Stucco', 'uStucco'), (r'U-Value with Brick', 'uBrick'),
]
VARIANTS = {'uWood': ('w', 'wood stud'), 'uMetal': ('m', 'metal stud'),
            'uStucco': ('s', 'stucco or siding'), 'uBrick': ('b', 'brick veneer')}
SHARED_CLTD = ('11', '16', '20')
JOINED = ('description', 'insulation', 'material', 'cover', 'underSlab')


class Opaque:
    """A walk down Table 4A. Headings set the columns; every line of a number cell becomes a record."""

    def __init__(self, book, cells):
        self.book, self.sections, self.section = book, {}, None
        self.columns, self.climate, self.heating, self.ctd = {}, [], [], []
        self.klass = self.scenario = self.cltd = None
        self.depths, self.shared, self.heading_open = {}, {}, False
        for row in rows_of(cells):
            self.row(row)
        for number in SHARED_CLTD:
            for record in self.sections[number]['records']:
                record['cltd'] = next(v for k, v in self.shared.items() if record['class' if number == '16' else 'number']
                                      .startswith(k) or number == '11' and not k[0].isdigit())

    def row(self, row):
        first = row[0]
        title = re.match(r'Construction Number (\d+)(A through 16F)? (.+)', first.text)
        if title:
            self.open(title.group(1), first)
            row = row[1:]
        if row and re.match(r'(Construction )?Number( Passive Floor)?$|(Wood|Metal) Door$', first.text):
            self.columns, self.depths, self.heading_open = {}, {}, True
        if self.heading_open and not self.numbers(first):
            self.open_columns(row)
        numbers = self.numbers(first)
        if first.x0 < 45 and not numbers and not first.lines[0].use:
            self.name(first)
        self.heading_open = self.heading_open and not numbers and first.lines[0].use != 'label'
        self.free([c for c in row if c is not first or not numbers], first if numbers else None)
        if numbers:
            self.records(first, numbers)

    def open(self, number, heading):
        heading.mark('text')
        text = [l.text for l in heading.lines]
        section = self.sections.setdefault(number, {'title': text[1], 'text': [], 'records': []})
        section['text'] += [t for t in text[2:] if t not in section['text']]
        if section is not self.section:
            self.klass = self.scenario = self.cltd = None
            self.columns, self.climate = {}, []
        self.section, self.section_id = section, number

    def open_columns(self, row):
        for cell in row:
            key = next((k for p, k in HEADINGS if re.match(p, cell.text)), None)
            middle = (cell.x0 + cell.x1) / 2
            if re.fullmatch(r"\d+'", cell.text):
                self.depths[int(cell.text[:-1])] = middle
            elif re.match(r'(Wood|Metal) Door$', cell.text):
                self.columns.update(number=cell.x0 + 10, description=cell.x1 - 20)
            elif key and not cell.lines[0].use:
                self.columns[key] = middle
            else:
                continue
            cell.mark('axis')

    def numbers(self, cell):
        if cell.x0 > 45:
            return []
        return [l for l in cell.lines if re.match(r'\d\d[A-FPR][A-E]?\d*-\S|[A-Q]\.$', l.text)]

    def name(self, first):
        """A class heading, such as an insulation level or a roof colour, or the kind of floor load."""
        if re.match(r'(Heating|Cooling) [Ll]oad', first.text):
            self.scenario = first.text
            first.mark('label')
        elif re.match(r'\d\d[A-FPR][A-E]?\b', first.text):
            self.klass = {'name': first.text, 'cut': first.y1 >= PAGE_BOTTOM}
            self.cltd = None
            first.mark('label')
        elif self.klass and self.klass['cut'] and first.y0 == 0:
            self.klass = {'name': f'{self.klass["name"]} {first.text}', 'cut': False}
            first.mark('label')

    def free(self, cells, first):
        cells = [c for c in cells if not any(l.use for l in c.lines) and not self.owner(c, first)]
        letters = [c for c in cells if c.text in ('L', 'M', 'H')]
        for cell in [c for c in cells if c not in letters and not any(is_number(l.text) for l in c.lines)]:
            cell.mark('text')
            self.section['text'] += [cell.text] if cell.text not in self.section['text'] else []
        numeric = [c for c in cells if is_number(c.text)]
        if len(letters) == 12:
            self.climate = [{'ctdF': next(v for v, a, b in self.ctd if a <= (c.x0 + c.x1) / 2 <= b), 'dailyRange': c.text}
                            for c in letters]
            self.section['cltdColumns'] = self.climate
        elif len(numeric) == 6 and not (first and self.scenario):
            self.ctd = [(number(c.text), c.x0, c.x1) for c in numeric]
            letters = numeric
            self.section['ctdF'] = [v for v, _, _ in self.ctd]
        elif len(numeric) == 16 and not first:
            self.heating = [content(c, 'axis') for c in numeric]
            self.section['htdF'] = self.heating
        elif len(numeric) == 12:
            values = [value(c) for c in numeric]
            if self.section_id in SHARED_CLTD:
                self.shared[first.text[:2] if self.section_id != '16' else first.text[:3]] = values
            else:
                self.cltd = values
        for cell in letters:
            cell.mark('axis')

    def owner(self, cell, first):
        return first and any(cell.covers(x) for x in [*self.columns.values(), *self.depths.values()])

    def class_name(self):
        return self.klass['name'] if self.klass else None

    def records(self, first, lines):
        first.mark('label')
        difference = [c for c in self.book.cells[first.page] if self.scenario and abs(c.y0 - first.y0) < 2
                      and is_number(c.text) and c.x0 > self.columns['u'] + 20]
        for i, line in enumerate(lines):
            printed = line.text.replace(' ', '')
            record = {'number': f'11{printed[0]}' if printed.endswith('.') else re.sub(r'w/m$|s/b$|p/r$', '', printed),
                      'class': printed[:3] if self.section_id == '16' else self.class_name()}
            if self.scenario:
                record['scenario'] = self.scenario
            for key, x in self.columns.items():
                if key not in ('number', 'notes'):
                    record[key] = self.read(first, key, x, i, len(lines), line.y)
            if self.depths:
                record['belowGradeU'] = [self.read(first, 'u', x, i, len(lines), line.y) for x in self.depths.values()]
                self.section['depthFt'] = list(self.depths)
            if difference:
                cooling = self.scenario.startswith('Cooling')
                record['ptdc' if cooling else 'ptdh'] = [value(c) for c in difference]
            if self.cltd:
                record['cltd'] = self.cltd
            self.section['records'] += self.expand({**record, 'page': first.page}, line.text)

    def read(self, first, key, x, i, n, y):
        cell = self.book.at(first.page, x, y)
        if cell is None and key in JOINED and self.section['records'][-1:]:
            return self.section['records'][-1][key]
        if cell is None:
            fail(f'page {first.page}: no {key} beside {first.text}')
        if key in JOINED:
            cell.mark('label')
            lines = [l.text for l in cell.lines]
            if len(lines) == n > 1 and key == 'description' and all(l[0].isupper() for l in lines):
                return lines[i]
            if key == 'insulation' and lines[0].startswith('Cavity:'):
                return {k.lower(): v for k, v in (l.split(': ') for l in lines)}
            return ' '.join(lines)
        line = pick(cell, i, n, y)
        numeric = is_number(line.text)
        line.use = 'value' if numeric or key == 'group' else 'label'
        return number(line.text) if numeric else line.text

    def expand(self, record, line):
        """Two U-value columns under one number are two constructions, as are the p and r floors of number 22."""
        pair = [k for k in VARIANTS if k in record]
        if pair:
            base = {k: v for k, v in record.items() if k not in pair}
            return [{**base, 'number': base['number'] + VARIANTS[k][0], 'printed': line, 'variant': VARIANTS[k][1],
                     'u': record[k]} for k in pair]
        if 'radiantNumber' in record:
            radiant = record.pop('radiantNumber')
            return [record, {**record, 'number': radiant}]
        if line.endswith('p/r'):
            return [{**record, 'number': record['number'] + s, 'printed': line} for s in 'pr']
        return [record]


def table_4a(book):
    def y(page, text):
        return (page, next(l.y for l in book.loose[page] if l.text.startswith(text)) - 1)
    start, notes, end = y(176, 'Table 4A'), y(229, 'Notes for Table 4A'), y(231, 'Table 4B')
    first = find(book, r'^Construction Number 11', 177)
    walk = Opaque(book, book.between((177, first.y0), notes))
    for section in walk.sections.values():
        for record in section['records']:
            record.pop('class') if record['class'] is None else None
    studs = plain(book, book.between((230, 145), (230, 215)), 1, ['item'], 'cavityInsulation')
    title = find(book, r'^Nominal R-Values for Ceiling', 230)
    inch = plain(book, block(book, title, (230, 400)), 1, ['item'], 'material')
    return {'title': 'Heating and cooling performance for opaque panels', 'pages': [176, 231],
            'units': {'u': 'Btu/h ft2 F', 'f': 'Btu/h ft F', 'cltd': 'F', 'ptdh': 'F', 'ptdc': 'F', 'depthFt': 'ft',
                      'shortestSideFt': 'ft', 'htdF': 'F', 'ctdF': 'F'},
            'constructions': walk.sections, 'metalStudCavity': studs, 'ceilingInsulation': inch,
            'text': book.rest(start, end)}


def loose_y(book, page, text):
    line = next((l for l in book.loose[page] if l.text.startswith(text)), None)
    return (page, line.y - 1) if line else fail(f'page {page}: no line starts with {text}')


def table_4b(book):
    start, end = loose_y(book, 231, 'Table 4B'), loose_y(book, 234, 'Table 4C')
    head = find(book, r'^Group Number$', 231)
    letters = [c for c in book.cells[231] if c.text in ('L', 'M', 'H')]
    ctd = [c for c in book.cells[231] if abs(c.y0 - 213) < 3]
    columns = [{'ctdF': next(content(d, 'axis') for d in ctd if d.covers((c.x0 + c.x1) / 2)), 'dailyRange': content(c, 'axis')}
               for c in letters]
    for cell in [c for c in book.cells[231] if head.y0 - 2 < c.y0 < head.y1]:
        cell.mark('axis')
    rows = []
    for row in rows_of(book.between((231, head.y1 - 2), (232, 425))):
        numbers = [c for c in row if is_number(c.text)]
        if len(numbers) != 12:
            continue
        group = book.at(row[0].page, head.x0 + 5, numbers[0].y0 + 5)
        kind = next(c for c in row if c.text in ('Wall', 'Partition'))
        rows.append({'group': content(group, 'label'), 'surface': content(kind, 'label'), 'values': [value(c) for c in numbers],
                     'page': row[0].page})
    return {'title': 'CLTD values for medium color exposed walls and garage partition walls', 'pages': [231, 234],
            'units': {'values': 'F'}, 'columns': columns, 'rows': rows, 'text': book.rest(start, end)}


def table_4cde(book):
    spaces = []
    for page, name, table in ((234, 'Garage 1', '4C'), (235, 'Garage 2', '4C'), (236, 'Sunroom 1', '4D'), (237, 'Sunroom 2', '4D')):
        rows = rows_of([c for c in book.cells[page] if c.y0 >= find(book, rf'Unconditioned Space {name}$', page).y1 - 2])[:4]
        ranges, rises = rows[2], rows[3]
        spaces.append({'table': table, 'space': name, 'page': page, 'winter': rows[0][1].text,
                       'winterAddF': added(rows[0][1].text), 'dailyRange': [c.text for c in ranges],
                       'summer': [c.text for c in rises], 'summerAddF': [added(c.text) for c in rises]})
        for cell in [c for row in rows for c in row]:
            cell.mark('value')
    title = find(book, r'Unconditioned Space Encapsulated Attic$', 238)
    rows = rows_of([c for c in book.cells[238] if title.y1 - 2 <= c.y0 < 299])
    attic = {'table': '4E', 'page': 238}
    for name, axis_row, value_row in (('winter', rows[1], rows[2]), ('summer', rows[4], rows[5])):
        attic[name] = {'outdoorF': [content(c, 'axis') for c in axis_row],
                       'atticF': [number(c.text.removesuffix('°F')) for c in value_row]}
        for cell in value_row:
            cell.mark('value')
    return {'title': 'Ambient temperature in a closed garage, sunroom or encapsulated attic', 'pages': [234, 239],
            'units': {'winterAddF': 'F added to the Table 1 heating dry bulb', 'summerAddF': 'F added to the Table 1 cooling dry bulb'},
            'spaces': spaces, 'encapsulatedAttic': attic,
            'text': book.rest(loose_y(book, 234, 'Table 4C'), loose_y(book, 239, 'Table 5A'))}


def added(text):
    found = re.search(r'\+ (\d+) ?°F', text)
    return int(found.group(1)) if found else 0 if 'no adjustment' in text else fail(f'no temperature in: {text}')


def table_5ab(book):
    start, end = loose_y(book, 239, 'Table 5A'), loose_y(book, 243, 'Table 5C')
    tables, title, part = [], None, None
    for row in rows_of(book.between(start, end)):
        first, texts = row[0], [c.text for c in row]
        season = next((re.search(r'— (Heating|Cooling)', t).group(1).lower() for t in texts if '— ' in t and 'per Hour' in t), None)
        if first.text.startswith('Default Air Change'):
            title = first.text
            first.mark('label')
        elif season:
            part = {'table': '5B' if 'Townhouses' in title else '5A', 'title': title, 'season': season, 'page': first.page,
                    'floorAreaFt2': [], 'rows': [], 'fireplaceX': row[-1].x0 + 9}
            tables.append(part)
        elif '1501 to 2000' in texts:
            part['floorAreaFt2'] = [content(c, 'axis') for c in row]
        elif first.text in ('Tight', 'Semi-Tight', 'Average', 'Semi-Loose', 'Loose'):
            fireplace = book.at(first.page, part['fireplaceX'], first.y0 + 5)
            part['rows'].append({'tightness': content(first, 'label'), 'values': [value(c) for c in row[1:6]],
                                 'fireplaceCfm': content(fireplace)})
        if season or first.text.startswith('Floor Area'):
            for cell in row:
                cell.mark('axis')
    for part in tables:
        part.pop('fireplaceX')
    return {'title': 'Infiltration air change values', 'pages': [239, 243],
            'units': {'values': 'air changes per hour', 'fireplaceCfm': 'cfm for one fireplace'}, 'tables': tables,
            'text': book.rest(start, end) + book.rest((250, 0), loose_y(book, 250, 'Table 6A'))}


def table_5c(book):
    start, end = loose_y(book, 243, 'Table 5C'), loose_y(book, 247, 'Table 5D and 5E')
    records, section, group = [], None, None
    for page in range(243, 248):
        cells = book.between((page, start[1] if page == 243 else 0), (page, end[1] if page == 247 else PAGE_BOTTOM))
        values = [l for c in sorted(cells, key=lambda c: c.x0) if c.x0 > 400 for l in c.lines]
        for line in sorted((l for c in cells if c.x0 < 45 for l in c.lines), key=lambda l: l.y):
            beside = [v for v in values if abs(v.y - line.y) < 6]
            line.use = 'label'
            for printed in beside:
                printed.use = 'value' if is_number(printed.text) else 'label'
            if line.x0 < 50:
                section, group = line.text, None
                if beside and beside[0].text != 'Tight':
                    records.append({'section': section, 'component': line.text, 'note': beside[0].text, 'page': page})
            elif not beside:
                group = line.text
            elif len(beside) == 3:
                tight, default, leaky = [number(v.text) for v in beside]
                records.append({'section': section, **({'group': group} if group else {}), 'component': line.text,
                                'tight': tight, 'default': default, 'leaky': leaky, 'page': page})
            else:
                records.append({'section': section, 'component': line.text, 'note': beside[0].text, 'page': page})
    return {'title': 'Effective leakage area of structural components', 'pages': [243, 247],
            'units': 'in2 at 4 Pa, in the basis printed in each section or group heading',
            'records': records, 'text': book.rest(start, end)}


def table_5de(book):
    start, end = loose_y(book, 247, 'Table 5D and 5E'), (250, 0)
    tables = []
    for name, page in (('5D', 248), ('5E', 249)):
        stack = next(row for row in rows_of(book.cells[page]) if row[0].text == 'C s Value')
        wind = []
        for row in rows_of(book.cells[page]):
            if len(row) == 3 and all(is_number(c.text) for c in row):
                label = book.at(page, 60, row[0].y0 + 3)
                shielding = next(c for c in book.cells[page] if c.covers(300) and abs(c.y1 - row[0].y0) < 3)
                wind.append({'class': int(label.text[0]), 'shielding': shielding.text, 'cw': [value(c) for c in row],
                             **({'defaultFor': label.text[-2:]} if 'Default' in label.text else {})})
                label.mark('label')
                shielding.mark('label')
        stories = next(row for row in rows_of(book.cells[page]) if row[0].text == 'One')
        tables.append({'table': name, 'page': page, 'stories': [content(c, 'axis') for c in stories],
                       'cs': [value(c) for c in stack[1:]], 'wind': wind})
    return {'title': 'Effective leakage cfm equation and coefficients', 'pages': [247, 249],
            'units': {'cs': 'stack coefficient', 'cw': 'wind shielding coefficient'}, 'tables': tables,
            'text': book.rest(start, end)}


def table_6(book):
    start, end = loose_y(book, 250, 'Table 6A'), loose_y(book, 253, 'Table 7')
    records, part = [], None
    for row in rows_of(book.between(start, loose_y(book, 251, 'Table 6B'))):
        first = row[0]
        if len(row) == 1:
            part = first.text if len(first.text) < 80 else part
            first.mark('text')
        elif first.text in ('Default Appliance Load', 'Item'):
            part = first.text if first.text != 'Item' else 'Internal Loads for Full Time Occupants, Guests and Plants'
            for cell in row:
                cell.mark('axis')
        elif len(row) == 4:
            records.append({'part': part, 'item': content(first, 'label'), 'sensible': content(row[1]),
                            'latent': content(row[2]), 'note': content(row[3], 'label'), 'page': first.page})
        else:
            records.append({'part': part, 'item': content(first, 'label'), 'note': content(row[1], 'label'), 'page': first.page})
    title = find(book, r'^Type of Appliance$', 252)
    appliances = plain(book, book.between((252, title.y0), (253, 0)), 2, ['appliance'], 'columns')
    appliances['columns'] = ['watts', 'sensible', 'latent', 'averageInUseOutput', 'percentUsedPerHour']
    return {'title': 'Internal loads', 'pages': [250, 253], 'units': {'sensible': 'Btu/h', 'latent': 'Btu/h', 'watts': 'W',
            'averageInUseOutput': 'fraction', 'percentUsedPerHour': 'fraction'},
            '6A': records, '6B': appliances, 'text': book.rest(start, end)}


def table_8(book):
    start, end = loose_y(book, 409, 'Table 8'), loose_y(book, 410, 'Table 9')
    title = find(book, r'^International Residential Code', 410)
    area = find(book, r'^Foor Area', 410)
    cells = [c for c in book.cells[410] if title.y1 - 2 <= c.y0 < 450]
    bedrooms = [c for c in cells if abs(c.y0 - 269) < 3]
    for cell in cells:
        if cell.y0 < area.y1 - 2:
            cell.mark('axis')
    rows = [{'floorAreaFt2': content(r[0], 'label'), 'cfm': [value(c) for c in r[1:]]}
            for r in rows_of([c for c in cells if c.y0 >= area.y1 - 2])]
    return {'title': 'Default ventilation rate for load calculations', 'pages': [409, 410], 'units': {'cfm': 'cfm'},
            'bedrooms': [c.text for c in bedrooms], 'rows': rows, 'text': book.rest(start, end)}


def table_9(book):
    start, end = loose_y(book, 410, 'Table 9'), loose_y(book, 411, 'Table 10A and')
    table = plain(book, book.between((411, 60), (411, 176)), 1, ['nominalDiameter'], 'pipe')
    return {'title': 'Heating load for hot water piping', 'pages': [410, 411], 'units': {'values': 'Btu/h ft F'}, **table,
            'text': book.rest(start, end)}


def table_11(book):
    start, end = loose_y(book, 412, 'Table 11'), (413, 0)
    title = find(book, r'^Default Blower Motor Power', 412)
    title.mark('label')
    watts, btuh = [content(c) for c in book.cells[412] if 360 < c.y0 < 366]
    return {'title': 'Blower motor power', 'pages': [412, 412], 'default': {'watts': watts, 'btuh': btuh},
            'text': book.rest(start, end)}


def table_12(book):
    start, end = loose_y(book, 413, 'Table 12'), loose_y(book, 414, 'Table 13')
    indoor = None
    head = [c for c in book.cells[413] if 124 < c.y0 < 130]
    altitude = [0 if c.text == 'Sea Level' else number(c.text.split()[0]) for c in head[1:6]]
    for cell in [c for c in book.cells[413] if 100 < c.y0 < 130]:
        cell.mark('axis')
        indoor = int(re.search(r'At (\d+)', cell.text).group(1)) if cell.text.startswith('Indoor Air') else indoor
    outdoor, inside = [], {indoor: []}
    for row in rows_of([c for c in book.cells[413] if 165 < c.y0 < 520]):
        left, right = [c for c in row if c.x0 < 400], [c for c in row if c.x0 > 400]
        if left:
            label = re.sub(r'— ?(?=\d)', '-', content(left[0], 'axis')) if '—' in left[0].text else content(left[0], 'axis')
            outdoor.append({'outdoorF': label, 'values': [value(c) for c in left[1:]]})
        if len(right) == 1:
            indoor = int(re.search(r'At (\d+)', right[0].text).group(1))
            inside[indoor] = []
            right[0].mark('axis')
        elif right:
            inside[indoor].append({'relativeHumidity': content(right[0], 'axis'), 'values': [value(c) for c in right[1:]]})
    return {'title': 'Moisture content of air at sea level and altitude, and makeup water', 'pages': [413, 414],
            'units': {'values': 'gr/lb', 'altitudeFt': 'ft', 'relativeHumidity': '%'}, 'altitudeFt': altitude,
            'outdoorAt80Rh': outdoor, 'indoorAt70F': inside[70], 'indoorAt75F': inside[75], 'text': book.rest(start, end)}


def table_13(book):
    start, end = loose_y(book, 414, 'Table 13'), (417, 612)
    section, records = None, []
    fields = ['noVaporSeal', 'vaporSealed', 'foilBacked']
    for row in rows_of(book.between((414, 385), (417, 249))):
        if len(row) == 1:
            section = content(row[0], 'label')
            continue
        labels = row[0].lines
        columns = [c.lines for c in row[1:]]
        for i, line in enumerate(labels):
            line.use = 'label'
            record = {'section': section, 'component': line.text, 'page': row[0].page}
            for field, printed in zip(fields, columns):
                matching = [l for l in printed if len(labels) == 1 or len(printed) == 1 or abs(l.y - line.y) < 6]
                for l in matching:
                    l.use = 'value'
                text = ' '.join(l.text for l in matching)
                record[field] = number(text) if is_number(text) else None if text in ('', '-') else text
            records.append({**record, **{f: None for f in fields if f not in record}})
    return {'title': 'Permeance of structural components and building materials (informative)', 'pages': [414, 417],
            'units': 'Btu/h per 100 ft2 per grain of moisture difference',
            'records': records, 'text': book.rest(start, end)}


TABLES = {
    '1a': table_1a, '1b': table_1b, '2a': table_2a, '2b': table_2b, '3': table_3, '4a': table_4a, '4b': table_4b,
    '4c-4e': table_4cde, '5a-5b': table_5ab, '5c': table_5c, '5d-5e': table_5de, '6': table_6, '7': duct_tables,
    '8': table_8, '9': table_9, '10': table_10, '11': table_11, '12': table_12, '13': table_13,
}


def value_lines(book):
    return {id(l): l.text for n in book.cells for c in book.cells[n] for l in c.lines if l.use == 'value' and is_number(l.text)}


def read_tables(folder):
    """Every file's content from a fresh reading, and the number cells each file took from the print."""
    book, files, printed = Book(folder), {}, {}
    for name, read in TABLES.items():
        before = value_lines(book)
        body = read(book)
        printed[name] = [t for i, t in value_lines(book).items() if i not in before]
        first, last = body['pages']
        files[name] = {'table': name, **body, 'corrections': [c for c in book.corrected if first <= c['page'] <= last
                                                             and not any(c in f['corrections'] for f in files.values())]}
    for name, found in broken_rules(files).items():
        files[name]['suspect'] = found + [{'where': w, 'why': y} for t, w, y in SUSPECT if t == name and y not in RULES]
    return book, files, printed


def build(folder):
    _, files, _ = read_tables(folder)
    target = folder / 'tables'
    target.mkdir(exist_ok=True)
    for name, body in files.items():
        (target / f'{name}.json').write_text(dumps(body))
    print(f'wrote {len(files)} files to {target}')


def dumps(body):
    """One record or row to a line, so that a difference between two readings is easy to see."""
    def lines(node, indent):
        flat = json.dumps(node, ensure_ascii=False)
        if len(flat) < 160 or not isinstance(node, (dict, list)):
            return flat
        pad, end = '\n' + ' ' * (indent + 1), '\n' + ' ' * indent
        if isinstance(node, dict):
            return '{' + pad + f',{pad}'.join(f'{json.dumps(k)}: {lines(v, indent + 1)}' for k, v in node.items()) + end + '}'
        return '[' + pad + f',{pad}'.join(lines(v, indent + 1) for v in node) + end + ']'
    return lines(body, 0) + '\n'


def rises(values, strictly=False):
    return all(a < b if strictly else a <= b for a, b in zip(values, values[1:]))


def falls(values, strictly=False):
    return rises(values[::-1], strictly)


def pressure(feet):
    return 14.696 * (1 - 6.8754e-6 * feet) ** 5.2559


def saturation(fahrenheit):
    """ASHRAE saturation pressure of water in psia, over ice below 32 F."""
    t = fahrenheit + 459.67
    if fahrenheit < 32:
        c = (-1.0214165e4, -4.8932428, -5.3765794e-3, 1.9202377e-7, 3.5575832e-10, -9.0344688e-14, 4.1635019)
        return math.exp(c[0] / t + c[1] + c[2] * t + c[3] * t**2 + c[4] * t**3 + c[5] * t**4 + c[6] * math.log(t))
    c = (-1.0440397e4, -1.1294650e1, -2.7022355e-2, 1.2890360e-5, -2.4780681e-9, 6.5459673)
    return math.exp(c[0] / t + c[1] + c[2] * t + c[3] * t**2 + c[4] * t**3 + c[5] * math.log(t))


def grains(fahrenheit, humidity, feet):
    vapor = saturation(fahrenheit) * humidity
    return 7000 * 0.621945 * vapor / (pressure(feet) - vapor)


def outdoor_grains(dry, wet, feet):
    at_wet = grains(wet, 1, feet) / 7000
    return 7000 * ((1093 - 0.556 * wet) * at_wet - 0.24 * (dry - wet)) / (1093 + 0.444 * dry - wet)


RULES = {
    'order': 'wet bulb is not above dry bulb, winter is colder than summer, and drier rooms give more design grains',
    'grains': 'design grains agree with the printed dry bulb, wet bulb and elevation within 10 gr/lb',
    'skylight': 'the skylight U-value is panel + curb + shaft, each times its printed area ratio, within 0.008',
    'frame': 'U-value and SHGC do not rise from metal to broken metal to wood to fiberglass frames',
    'depth': 'below-grade U-value falls with depth and stays under the above-grade U-value',
    'insulation': 'U-value or F-value falls as the insulation R-value in the same construction rises',
    'cltd': 'CLTD rises one for one with the design temperature difference, and by a fixed step with daily range',
    'share': 'the floor temperature difference is a fixed share of the design temperature difference',
    'same': 'one construction number has one U-value for heating and one for cooling, wherever it is printed',
    'label': 'the insulation text says the R-value in the construction number',
    'monotonic': 'values rise or fall one way along each axis',
    'sum': 'the supply and return shares of the surface area factor add to one',
    'base': 'the correction is one at the base case',
    'reprint': 'a table printed twice has the same values both times',
    'moisture': 'moisture content agrees with the printed dry bulb, humidity and altitude within 2 percent',
    'watts': 'Btu/h is watts times 3.413',
}


def broken_rules(files):
    found = {name: [] for name in files}
    for table, where, rule, holds in physics(files):
        if not holds and {'where': where, 'why': rule} not in found[table]:
            found[table].append({'where': where, 'why': rule})
    return found


def physics(f):
    """Every rule applied to every place it covers: (table, place, rule, whether it holds)."""
    for table in ('1a', '1b'):
        for s in f[table]['stations']:
            where = f'{s["name"]}, {s["state"]}, page {s["page"]}'
            g = [s['grains55'], s['grains50'], s['grains45']]
            if s['wetBulbF'] is None or None in g:
                continue
            yield table, where, 'order', (s['wetBulbF'] <= s['cooling1F'] and s['heating99F'] < s['cooling1F'] and rises(g, True))
            if s['elevationFt'] is not None:
                outside = outdoor_grains(s['cooling1F'], s['wetBulbF'], s['elevationFt'])
                rooms = [grains(75, rh, s['elevationFt']) for rh in (.55, .50, .45)]
                yield table, where, 'grains', all(abs(outside - r - p) <= 10 for r, p in zip(rooms, g))
    yield from physics_glass(f)
    yield from physics_opaque(f['4a']['constructions'], f['4b']['rows'][0]['values'])
    for row in f['4b']['rows']:
        off = unsteady(row['values'], f['4b']['columns'], f['4b']['rows'][0]['values'])
        yield '4b', f'group {row["group"]} {row["surface"]}{off}', 'cltd', not off
    yield from physics_air(f)
    for variant in f['7']['variants']:
        yield from physics_duct(variant, f['7']['variants'][0])
    yield from physics_small(f)


def physics_glass(f):
    curb = {r['wall']: r['values'] for r in f['2b']['2B-3']['defaultU']['rows']}
    ratio = {a['part'].split(' ')[0]: a['ratio'] for a in f['2b']['2B-3']['defaultAreaRatios']}
    walls = [('Uninsulated Metal', 'Plywood Shaft'), ('Wood Curb', 'Plywood Shaft'), ('R-6 Insulation', 'R-6 Insulation')]
    lined = [r for r in f['2a']['records'] if 'panelU' in r and 'Shaft' in r['curb']]
    area = next(re.search(r'AR glazing = A dome / A opening = ([\d.]+)', t['text']) for t in f['2a']['text'] if 'A dome /' in t['text'])
    dome = lambda r: float(area.group(1)) if 'Dome' in r['heading'] else 1
    implied = sorted((list(r['columns'].values())[2]['uEff'] - r['panelU'] * dome(r) - curb['R-6 Insulation'][0] * ratio['Small'])
                     / ratio['Light'] for r in lined)[len(lined) // 2]
    yield '2a', 'every insulated light shaft, against the R-6 shaft U-value in 2B-3', 'skylight', (
        abs(implied - curb['R-6 Insulation'][1]) < 0.006)
    for r in f['2a']['records']:
        cells, where = list(r.get('columns', {}).values()), f'{r["number"]} page {r["page"]}'
        if 'panelU' in r:
            size = ratio['Large' if r['curb'].startswith('Large') else 'Small']
            shaft = ratio['Light'] if 'Shaft' in r['curb'] else 0
            wrong = []
            for (a, b), cell, name in zip(walls, cells, ('metal curb', 'wood curb', 'insulated curb')):
                wall = implied if b == 'R-6 Insulation' else curb[b][1]
                expected = r['panelU'] * dome(r) + curb[a][0] * size + wall * shaft
                wrong += [name] if abs(expected - cell['uEff']) > 0.0081 else []
            yield '2a', where + (' panel U-value' if len(wrong) == 3 else ''.join(f' {w}' for w in wrong)), 'skylight', not wrong
        elif cells and 'u' in cells[0]:
            yield '2a', where, 'frame', falls([c['u'] for c in cells]) and falls([c['shgc'] for c in cells])
    three = f['3']
    for row in three['3D-2']['rows']:
        rising = row['exposure'] in ('South', 'SE/SW')
        yield '3', f'3D-2 {row["exposure"]}', 'monotonic', (rises if rising else falls)(row['values'], True)
    for row in three['3D-3']['rows']:
        yield '3', f'3D-3 {row["exposure"]}', 'monotonic', falls(row['values'], True)
    for row in three['3E-1']['rows']:
        yield '3', f'3E-1 {row["exposure"]}', 'monotonic', falls(row['values'])
    for row in three['3D-4']['rows']:
        for i in range(0, 9, 3):
            shades = row['values'][i:i + 3]
            yield '3', f'3D-4 option {row["option"]} shades {i + 1} to {i + 3}', 'monotonic', None in shades or falls(shades)
    yield '3', '3D-5 and 2B-5', 'reprint', [r['values'] for r in three['3D-5']['rows']] == [r['values'] for r in f['2b']['2B-5']['rows']]
    yield '3', 'basis U-values in 2A and 3', 'reprint', three['mj8AeBasisU'] == f['2a']['coolingHtmBasisU']


def unsteady(values, columns, model):
    """The columns whose CLTD does not follow the step of a model row."""
    rest = [v - m for v, m in zip(values, model)]
    base = sorted(rest)[len(rest) // 2]
    return ''.join(f' column {c["ctdF"]}{c["dailyRange"]}' for v, c in zip(rest, columns) if abs(v - base) > 0.051)


def resistance(record):
    text = record.get('insulation') or ''
    text = ' '.join(text.values()) if isinstance(text, dict) else text
    text = re.sub(r' (or|to) R-\d+', '', text)
    found = [float(r) for r in re.findall(r'R-(\d+(?:\.\d+)?)', text)]
    return sum(found) if found else 0 if re.match(r'None|No |R-0', text) else None


def physics_opaque(constructions, model):
    radiant = int(re.search(r'\(HTD \+ (\d+)\)', ' '.join(constructions['22']['text'])).group(1))
    for section in constructions.values():
        groups, seen = {}, {}
        for r in section['records']:
            where = f'{r["number"]} page {r["page"]}'
            if 'belowGradeU' in r and not re.search(r'3 [Ff]eet', f'{r["insulation"]} {r.get("coverage")}'):
                depths = [r['u'], *r['belowGradeU']]
                yield '4a', where, 'depth', falls(depths, True)
            if 'cltd' in r:
                off = unsteady(r['cltd'], section['cltdColumns'], model)
                yield '4a', where + off, 'cltd', not off
            for key, axis_name, extra in (('ptdh', 'htdF', radiant if r['number'].endswith('r') else 0), ('ptdc', 'ctdF', 0)):
                if key in r:
                    drive = [t + extra for t in section[axis_name]]
                    share = sorted(v / d for d, v in zip(drive, r[key]))[len(drive) // 2]
                    off = [t for t, d, v in zip(section[axis_name], drive, r[key]) if abs(v - share * d) > 0.11]
                    yield '4a', f'{where} {key}' + ''.join(f' column {t}' for t in off), 'share', not off
            u = r.get('u', r.get('f'))
            load = r.get('scenario', '')[:7]
            yield '4a', where, 'same', seen.setdefault((r['number'], load), u) == u
            code = re.match(r'(?:19|20)[A-Z]-(\d+)', r['number'])
            if code:
                printed = [int(n) for n in re.findall(r'R-(\d+)', r.get('insulation') or r['description'])] or [0]
                yield '4a', f'{where} {load.lower()} insulation text', 'label', int(code.group(1)) == printed[0]
            level = int(code.group(1)) if code else resistance(r)
            if level is not None:
                same = tuple(str(r.get(k)) for k in ('class', 'scenario', 'variant', 'finish', 'core', 'coverage', 'stud', 'soil', 'cover',
                                                     'attribute', 'shortestSideFt', 'underSlab', 'material')) + (r['number'][-1:],)
                partial = re.match(r'(R-\d+) .*plus 3 feet', r['insulation']) if isinstance(r.get('insulation'), str) else None
                same += (partial.group(1) if partial else '',)
                groups.setdefault(same, []).append((level, u, where, r.get('belowGradeU', [])))
        for group in groups.values():
            group.sort(key=lambda g: g[0])
            for (r1, u1, _, b1), (r2, u2, where, b2) in zip(group, group[1:]):
                yield '4a', where, 'insulation', r1 == r2 or u2 <= u1 and all(y <= x for x, y in zip(b1, b2))


def physics_air(f):
    parts = f['5a-5b']['tables']
    for part in parts:
        where = f'{part["title"]}, {part["season"]}'
        grid = [r['values'] for r in part['rows']]
        yield '5a-5b', where, 'monotonic', all(falls(r, True) for r in grid) and all(rises(c, True) for c in zip(*grid))
        yield '5a-5b', where + ' fireplace', 'monotonic', rises([r['fireplaceCfm'] for r in part['rows']])
    for hot, cold in zip(parts[::2], parts[1::2]):
        yield '5a-5b', cold['title'] + ', cooling under heating', 'monotonic', all(
            a > b for x, y in zip(hot['rows'], cold['rows']) for a, b in zip(x['values'], y['values']))
    for r in f['5c']['records']:
        if r.get('tight') is not None:
            yield '5c', f'{r["component"]}, {r["section"]}, page {r["page"]}', 'monotonic', rises([r['tight'], r['default'], r['leaky']])
    for part in f['5d-5e']['tables']:
        grid = [w['cw'] for w in part['wind'] if None not in w['cw']]
        yield '5d-5e', part['table'], 'monotonic', rises(part['cs'], True) and all(rises(r, True) for r in grid) and all(
            falls(c, True) for c in zip(*grid))


def physics_duct(v, base):
    name = v['id']
    for part, by_row in (('heatLoss', falls), ('sensible', None), ('latent', rises)):
        if name in ('7K', '7L'):
            continue
        rows = v[part]['values']
        axis_name = next(s[2] for s in DUCT_SECTIONS if s[1] == part)
        for label, row in zip(v[part][axis_name], rows):
            yield '7', f'{name} {part} along row {label}', 'monotonic', rises(row)
        if part == 'sensible' or part == 'heatLoss' and name in ('7M', '7N'):
            continue
        for column, values in zip(v[part]['floorArea'], zip(*rows)):
            yield '7', f'{name} {part} down column {column}', 'monotonic', by_row(values)
    for part in ('heatLossLeakage', 'sensibleLeakage'):
        for level, values in zip(v[part]['insulation'], zip(*v[part]['values'])):
            yield '7', f'{name} {part} down column {level}', 'monotonic', rises(values)
        ones = [[set(row) == {1} for row in x[part]['values']] for x in (v, base)]
        yield '7', f'{name} {part}', 'base', sum(ones[0]) >= 1 and all(a or not b for a, b in zip(*ones))
    yield '7', f'{name} latentLeakage', 'monotonic', rises(v['latentLeakage']['values'])
    for part in ('heatLossInsulation', 'sensibleInsulation', 'latentLeakage'):
        if part != 'latentLeakage':
            yield '7', f'{name} {part}', 'monotonic', falls(v[part]['values'])
        yield '7', f'{name} {part}', 'base', v[part]['values'][base[part]['values'].index(1)] == 1
    if 'surfaceFactors' in v:
        for label, s, r in zip(v['surfaceFactors']['leakage'], v['surfaceFactors']['supply'], v['surfaceFactors']['return']):
            yield '7', f'{name} surfaceFactors {label}', 'sum', abs(s + r - 1) < 0.0011
    if 'defaultArea' in v:
        for side in ('supply', 'return'):
            yield '7', f'{name} defaultArea {side}', 'monotonic', rises(v['defaultArea'][side])


def physics_small(f):
    grid = [r['cfm'] for r in f['8']['rows']]
    yield '8', 'Table 8', 'monotonic', all(rises(r, True) for r in grid) and all(rises(c, True) for c in zip(*grid))
    grid = [r['values'] for r in f['9']['rows']]
    yield '9', 'Table 9', 'monotonic', all(falls(r, True) for r in grid) and all(rises(c, True) for c in zip(*grid))
    ten = f['10']
    for part, field in (('10A', 'acf'), ('10B', 'densityLbPerFt3')):
        yield '10', part, 'monotonic', falls(ten[part]['values'], True)
        for other in ten['otherPrints']:
            again = dict(zip(other['altitudeFt'], other[field]))
            yield '10', f'{part} and page {other["page"]}', 'reprint', all(
                again[a] == v for a, v in zip(ten[part]['altitudeFt'], ten[part]['values']))
    blower = f['11']['default']
    yield '11', 'Table 11', 'watts', abs(blower['watts'] * 3.413 - blower['btuh']) < 1
    air = f['12']
    parts = [('outdoorAt80Rh', r['outdoorF'], r['outdoorF'], .8, r['values']) for r in air['outdoorAt80Rh']]
    parts += [(p, r['relativeHumidity'], t, r['relativeHumidity'] / 100, r['values'])
              for p, t in (('indoorAt70F', 70), ('indoorAt75F', 75)) for r in air[p]]
    for part, label, dry, humidity, values in parts:
        for feet, v in zip(air['altitudeFt'], values):
            where = f'{part} row {label} at {feet} ft'
            if isinstance(dry, int):
                yield '12', where, 'moisture', abs(grains(dry, humidity, feet) / v - 1) < 0.02
        yield '12', f'{part} row {label}', 'monotonic', rises(values, True)
    for part in ('outdoorAt80Rh', 'indoorAt70F', 'indoorAt75F'):
        yield '12', f'{part} down the columns', 'monotonic', all(rises(c, True) for c in zip(*[r['values'] for r in air[part]]))


def numbers_in(node):
    if isinstance(node, dict):
        return [n for v in node.values() for n in numbers_in(v)]
    if isinstance(node, list):
        return [n for v in node for n in numbers_in(v)]
    return [node] if node is None or isinstance(node, (int, float)) else []


def differences(old, new, path=''):
    if isinstance(old, dict) and isinstance(new, dict):
        for key in [*old, *[k for k in new if k not in old]]:
            yield from differences(old.get(key, 'absent'), new.get(key, 'absent'), f'{path}/{key}')
    elif isinstance(old, list) and isinstance(new, list) and len(old) == len(new):
        for i, (a, b) in enumerate(zip(old, new)):
            yield from differences(a, b, f'{path}/{i}')
    elif old != new or type(old) is not type(new):
        yield f'{path}: the file has {str(old)[:60]}, the print has {str(new)[:60]}'


def coverage(book, files, printed):
    """Every ruled cell that holds a bare number is used, and every number taken from the print reached its file."""
    uses, skipped = Counter(), 0
    for page, cells in book.cells.items():
        for cell in cells:
            for line in cell.lines:
                if is_number(line.text) and line.text != '~':
                    uses[line.use] += 1
                    if line.use in ('value', 'axis', 'label'):
                        continue
                    if any(page == p and words in cell.text for p, words, _ in SKIPPED):
                        skipped += 1
                    else:
                        yield f'page {page}: {line.text} at y {round(line.y)} is not used'
                elif line.use is None and re.search(r'\d', line.text):
                    yield f'page {page}: the cell line "{line.text[:50]}" is not used'
    print('  cells with a bare number:', ', '.join(f'{n} {u}' for u, n in uses.items()), f'({skipped} of them listed in SKIPPED)')
    for name, body in files.items():
        lost = Counter(number(t) for t in printed[name]) - Counter(numbers_in(body))
        if lost:
            yield f'{name}: printed numbers that are not in the file: {dict(list(lost.items())[:5])}'
        blanks = sum(n for t, n, _ in BLANKS if t == name)
        dashes, empty = sum(t == '~' for t in printed[name]), numbers_in(body).count(None)
        if empty != dashes + blanks:
            yield f'{name}: {empty} empty values, but the print has {dashes} dashes and {blanks} listed blanks'


def complete(files):
    """Every array is as long as its axes, and nothing is null unless the print has a dash or a blank there."""
    def size(ok, where):
        if not ok:
            yield f'{where}: a gap or a wrong length'
    for name in ('1a', '1b'):
        for s in files[name]['stations']:
            yield from size({*STATION_FIELDS, 'name', 'state', 'page'} <= {*s}, f'{name} {s["name"]}, page {s["page"]}')
    opaque = files['4a']['constructions']
    yield from size([*opaque] == [str(n) for n in range(11, 23)], '4a construction numbers')
    for section in opaque.values():
        for r in section['records']:
            lengths = {'belowGradeU': 'depthFt', 'cltd': 'cltdColumns', 'ptdh': 'htdF', 'ptdc': 'ctdF'}
            good = None not in numbers_in(r) and ('u' in r or 'f' in r) and all(
                len(r[k]) == len(section[a]) for k, a in lengths.items() if k in r)
            yield from size(good and None not in r.values(), f'4a {r["number"]}, page {r["page"]}')
    four = files['4b']
    yield from size(len(four['rows']) == 22 and all(len(r['values']) == 12 for r in four['rows']), '4b')
    for part in files['5a-5b']['tables']:
        yield from size(len(part['rows']) == 5 and all(len(r['values']) == 5 for r in part['rows']), f'5a-5b page {part["page"]}')
    ducts = files['7']['variants']
    yield from size(len({v['id'] for v in ducts}) == 34, '7 variants')
    for v in ducts:
        for part, rows, columns in (('heatLoss', 6, 5), ('sensible', 5, 5), ('latent', 7, 5), ('heatLossLeakage', 5, 4),
                                    ('sensibleLeakage', 5, 4)):
            grid = v[part]['values']
            yield from size(len(grid) == rows and all(len(r) == columns and None not in r for r in grid), f'7 {v["id"]} {part}')
            axes = [a for k, a in v[part].items() if k not in ('heading', 'values')]
            yield from size(sorted(map(len, axes)) == sorted((rows, columns)), f'7 {v["id"]} {part} axes')
            yield from size(axes == [a for k, a in ducts[0][part].items() if k not in ('heading', 'values')], f'7 {v["id"]} {part} axes')
        yield from size(('defaultArea' in v and 'surfaceFactors' in v) != ('storyFactors' in v), f'7 {v["id"]} surface area')
    for name, body in files.items():
        yield from small_grids(body, name)


def small_grids(node, path):
    if isinstance(node, dict):
        rows = node.get('rows')
        if rows and all('values' in r for r in rows):
            lengths = {len(r['values']) for r in rows}
            axes = [len(a) for a in node.values() if isinstance(a, list) and a is not rows]
            if len(lengths) != 1 or lengths - set(axes) and axes:
                yield f'{path}: rows of different lengths'
        for key, child in node.items():
            yield from small_grids(child, f'{path}/{key}')
    elif isinstance(node, list):
        for i, child in enumerate(node):
            yield from small_grids(child, f'{path}/{i}')


def lab_tables(source):
    """The literal tables of the lab's program, by variable name. Its logic is not read."""
    found = {}
    for name, body in re.findall(r"\n {4}(\w+) = (\{\n(?:(?!\n {4}\}).)*\n {4}\})\[", source, re.S):
        found[name] = {k: ast.literal_eval(v) for k, v in re.findall(r"'([^']+)' => (\[.*\]),", body)}
    for name, body in re.findall(r'\n {4}(\w+) = (\[(?:(?!\n\n|\n {4}\w).)*\])', source, re.S):
        body = re.sub(r'#.*', '', body)
        body = re.sub(r'HPXML::(\w+) =>', r"'\1':", body)
        if re.fullmatch(r"[\s\d.,\-\[\]{}':\w]*", body):
            try:
                found[name] = ast.literal_eval(re.sub(r'\s+', ' ', body))
            except (ValueError, SyntaxError):
                continue
    for name, body in re.findall(r'\n {4}(\w+) = (\{ HPXML::Leakiness.*?\})(?=\n)', source, re.S):
        found[name] = ast.literal_eval(re.sub(r'\s+', ' ', re.sub(r'HPXML::(\w+) =>', r"'\1':", body)))
    for name, body in re.findall(r'\n {4}(\w+_horiz) = ([\d.]+)', source):
        found[name] = float(body)
    return found


COMPASS = {'S': ('S', 'South'), 'SW': ('SE/SW', 'South-East and South-West'), 'W': ('E/W', 'East and West'), 'NW': ('NE/NW',),
           'N': ('N', 'North')}
LAB_DUCTS = {'bhlf_table': ('heatLoss',), 'hl_rcorr_table': ('heatLossInsulation',), 'hl_lcf_table': ('heatLossLeakage',),
             'bsgf_table': ('sensible',), 'sg_rcorr_table': ('sensibleInsulation',), 'sg_lcf_table': ('sensibleLeakage',),
             'blg_table': ('latent',), 'lg_lcf_table': ('latentLeakage',)}


def flat(node):
    return [n for v in node for n in flat(v)] if isinstance(node, list) else [node]


def second_copy(files, lab):
    """Pairs to compare: (where, values in the file, values in the lab's program)."""
    exposure = lambda table: {r['exposure']: r['values'] for r in table['rows']}
    three = files['3']
    for part, name in (('3D-2', 'psf'), ('3E-1', 'slm_avg')):
        rows = exposure(three[part])
        for i, side in enumerate(['S', 'SW', 'W', 'NW', 'N', 'NE', 'E', 'SE', 'S']):
            side = {'NE': 'NW', 'E': 'W', 'SE': 'SW'}.get(side, side)
            mine = next((rows[k] for k in COMPASS[side] if k in rows), None)
            if mine:
                yield f'3 {part} {side}', mine, lab[name][i]
    yield '3 3D-2 Horizontal', exposure(three['3D-2'])['Horizontal'], lab['psf_horiz']
    yield '3 3D-2 latitude', three['3D-2']['latitudeN'], lab['psf_lats']
    yield '3 3E-1 latitude', three['3E-1']['latitudeN'], lab['alm_avg_lats']
    for column, name in enumerate(('clf_avg_nois', 'clf_avg_is')):
        rows = exposure(three['3D-3'])
        mine = [next(rows[k] for k in COMPASS[s] if k in rows)[column] for s in ('S', 'SW', 'W', 'NW', 'N', 'NW', 'W', 'SW', 'S')]
        yield f'3 3D-3 column {column + 1}', mine, lab[name]
        yield f'3 3D-3 column {column + 1} Horizontal', [rows['Horizontal'][column]], [lab[f'{name}_horiz']]
    for row in three['3D-4']['rows']:
        if row['glazing'] in lab['window_isc']:
            yield f'3 3D-4 {row["glazing"]}', row['values'], lab['window_isc'][row['glazing']]
    parts = files['5a-5b']['tables']
    shapes = [lab['ach_table_sfd_htg'][0], lab['ach_table_sfd_clg'][0], lab['ach_table_sfd_htg'][1], lab['ach_table_sfd_clg'][1],
              lab['ach_table_mf_htg'], lab['ach_table_mf_clg']]
    for part, theirs in zip(parts, shapes):
        for row, name in zip(part['rows'], ('VeryTight', 'Tight', 'Average', 'Leaky', 'VeryLeaky')):
            yield f'5a-5b page {part["page"]} {part["season"]} {row["tightness"]}', row['values'], theirs[f'Leakiness{name}']
    for v in files['7']['variants']:
        name = re.sub(r'^(7[JOP])-?(\d)$', r'\1-\2', v['id'])
        for key, (part,) in LAB_DUCTS.items():
            yield f'7 {v["id"]} {part}', flat(v[part]['values']), flat(lab[key][name])
        for key, part in (('duct_area_table', 'defaultArea'), ('saf_table', 'surfaceFactors')):
            if part in v:
                yield f'7 {v["id"]} {part}', flat([list(p) for p in zip(v[part]['supply'], v[part]['return'])]), flat(lab[key][name])


def compare(files):
    path = Path.home() / LAB
    if not path.exists():
        yield f'{path} is missing; run lab.py once to fetch it'
        return
    lab, per_file = lab_tables(path.read_text()), Counter()
    for where, mine, theirs in second_copy(files, lab):
        if len(mine) != len(theirs):
            yield f'{where}: {len(mine)} values here, {len(theirs)} in the lab program'
        for i, (a, b) in enumerate(zip(mine, theirs)):
            if a is None or abs(a - b) > 1e-9:
                yield f'{where}, value {i + 1}: the lab program differs'
            else:
                per_file[where.split(' ')[0]] += 1
    print('  equal to the lab program:', ', '.join(f'{n} in {k}' for k, n in per_file.items()), f', {sum(per_file.values())} in all')


def check(folder, target):
    book, fresh, printed = read_tables(folder)
    files = {n: json.loads((target / f'{n}.json').read_text()) if (target / f'{n}.json').exists() else fail(f'{n}.json is missing')
             for n in TABLES}
    found = {(t, s['where'], s['why']) for t, places in broken_rules(files).items() for s in places}
    listed = {entry for entry in SUSPECT if entry[2] in RULES}
    applied = Counter(rule for _, _, rule, _ in physics(files))
    results = {
        'rebuild': [f'{n}{d}' for n in TABLES for d in differences(files[n], json.loads(json.dumps(fresh[n])))],
        'coverage': list(coverage(book, files, printed)),
        'complete': list(complete(files)),
        'physics': [f'{t}: {w}: broken: {RULES[r]}' for t, w, r in sorted(found - listed)]
        + [f'{t}: {w}: listed in SUSPECT but holds: {r}' for t, w, r in sorted(listed - found)],
        'second copy': list(compare(files)),
    }
    print('  physics:', ', '.join(f'{n} {r}' for r, n in applied.items()), f', {len(listed)} known exceptions')
    for name, problems in results.items():
        print(f'{"FAIL" if problems else "ok  "} {name}' + (f': {len(problems)}' if problems else ''))
        for problem in problems[:10]:
            print(f'       {problem}')
    sys.exit(1 if any(results.values()) else 0)


FACINGS = {'north': ('N', 4), 'northeast': ('NE/NW', 5), 'east': ('E/W', 6), 'southeast': ('SE/SW', 7), 'south': ('S', 0),
           'southwest': ('SE/SW', 1), 'west': ('E/W', 2), 'northwest': ('NE/NW', 3)}
CHARTED_HOURS = 12
RANGES = {'L': 'low', 'M': 'medium', 'H': 'high'}
RANGE_SHIFT = {'L': 4, 'M': 0, 'H': -5}
STAGES = {'0.06 / 0.06': 'extremely-sealed', '0.09 / 0.15': 'notably-sealed', '0.12 / 0.24': 'sealed',
          '0.24 / 0.47': 'partially-sealed', '0.35 / 0.70': 'not-sealed'}
SHADES = ('blinds', 'rollerShade', 'drapes')
SHADE_KINDS = (('dark', 'medium', 'light'), ('dark', 'translucent', 'white'), ('high', 'average', 'low'))


def base_difference(where, values):
    columns = [(10, 'L'), (10, 'M'), (15, 'L'), (15, 'M'), (15, 'H'), (20, 'L'), (20, 'M'), (20, 'H'), (25, 'M'), (25, 'H'),
               (30, 'H'), (35, 'H')]
    base = values[columns.index((20, 'M'))]
    for (difference, day), printed in zip(columns, values):
        if abs(printed - (base + difference - 20 + RANGE_SHIFT[day])) > 0.11:
            fail(f'{where}: the cooling difference at {difference} {day} is not the base value plus a shift')
    return base


def engine_glass(three, lab):
    def named(table, *names):
        return next(r['values'] for r in table['rows'] if r['exposure'] in names)

    def facing(short, row):
        averages = named(three['3D-3'], short)
        slm = [r['values'] for r in three['3E-1']['rows'] if r['exposure'] in COMPASS.get(short.split('/')[-1], ())]
        return {
            'peakSun': named(three['3D-2'], short, 'North' if short == 'N' else 'South'),
            'averageLoad': {'bare': averages[0], 'shaded': averages[1]},
            'hourlyLoad': {'bare': lab['clf_hr_nois'][row][:CHARTED_HOURS], 'shaded': lab['clf_hr_is'][row][:CHARTED_HOURS]},
            'averageShadeLine': slm[0] if slm else [0] * len(three['3E-1']['latitudeN']),
            'hourlyShadeLine': [[latitude[hour // 3] for hour in range(CHARTED_HOURS)] for latitude in lab['slm_hr'][row]]}

    flat_average = named(three['3D-3'], 'Horizontal')
    shades = []
    for row in three['3D-4']['rows']:
        if None in row['values']:
            continue
        cells = iter(row['values'])
        shades.append({'panes': int(row['glazing'][0]), 'solarHeatGainCoefficient': row['shgc'],
                       **{name: {kind: next(cells) for kind in kinds} for name, kinds in zip(SHADES, SHADE_KINDS)}})
    return {
        'sunLatitudes': three['3D-2']['latitudeN'], 'averageShadeLineLatitudes': three['3E-1']['latitudeN'],
        'hourlyShadeLineLatitudes': lab['slm_hr_lats'],
        'facings': {name: facing(short, row) for name, (short, row) in FACINGS.items()},
        'horizontal': {'peakSun': named(three['3D-2'], 'Horizontal'),
                       'averageLoad': {'bare': flat_average[0], 'shaded': flat_average[1]},
                       'hourlyLoad': {'bare': lab['clf_hr_nois_horiz'][:CHARTED_HOURS],
                                      'shaded': lab['clf_hr_is_horiz'][:CHARTED_HOURS]}},
        'hourlyTemperatureShift': {RANGES[d]: hours[:CHARTED_HOURS] for d, hours in zip('LMH', lab['hta'])},
        'shades': shades}


def engine_opaque(four, walls):
    def decks(number):
        found = {}
        for letter, name in (('A', 'dark'), ('B', 'light'), ('C', 'white')):
            rows = sorted((float(r['number'].split('-')[1]), base_difference(r['number'], r['cltd']))
                          for r in four[number]['records'] if re.fullmatch(rf'{number}{letter}-\d+', r['number']))
            found[name] = {'at': [r for r, _ in rows], 'values': [v for _, v in rows]}
        return found

    def only(number, prefix=''):
        found = {base_difference(r['number'], r['cltd']) for r in four[number]['records'] if r['number'].startswith(prefix)}
        return found.pop() if len(found) == 1 else fail(f'{number}{prefix}: more than one cooling difference')

    def slab(prefix):
        rows = [r for r in four['21']['records'] if r['number'].startswith(prefix)]
        return {'at': [r['shortestSideFt'] for r in rows], 'values': [r['u'] for r in rows]}

    soils = {'h': 'heavyWet', 'm': 'mixed', 'l': 'lightDry'}
    edges = {r['number']: r['f'] for r in four['22']['records']}
    steps = [0, 5, 10, 15]
    grouped = {(r['group'], r['surface']): base_difference(r['group'], r['values']) for r in walls['rows']}
    return {
        'doorDifference': only('11'), 'openFloorDifference': only('20'),
        'wallDifference': {g: {'sunlit': grouped[g, 'Wall'], 'shaded': grouped[g, 'Partition']} for g in 'ABCDEFGHIJK'},
        'atticDifference': [only('16', f'16{letter}') for letter in 'ABCDEF'],
        'deckOnBeamsDifference': decks('17'), 'deckOnJoistsDifference': decks('18'),
        'basementSlabUValue': {'bare': slab('21A'), 'insulated': slab('21B')},
        'slabEdgeFactor': {name: {word: {'at': steps, 'values': [edges[f'22A-p{soil}'] if r == 0 else edges[f'22{letter}-{r}p{soil}']
                                                                for r in steps]} for soil, word in soils.items()}
                           for name, letter in (('vertical', 'B'), ('under', 'C'), ('both', 'D'))}}


def engine_air(changes, leakage):
    keys = ['oneStory', 'oneStory', 'twoStory', 'twoStory', 'fewExposures', 'fewExposures']
    default = {k: {} for k in keys}
    for key, part in zip(keys, changes['tables']):
        default[key][part['season']] = {r['tightness'].lower(): r['values'] for r in part['rows']}
    return {
        'floorAreaUpTo': [900, 1500, 2000, 3000], 'airChanges': default,
        'fireplaceCfm': {r['tightness'].lower(): r['fireplaceCfm'] for r in changes['tables'][0]['rows']},
        'leakageArea': {name: {'stack': part['cs'], 'wind': [w['cw'] for w in part['wind']]}
                        for name, part in zip(('threeOrFourExposures', 'oneOrTwoExposures'), leakage['tables'])}}


def engine_ducts(seven):
    def factor(v, part, rows):
        leak = v[f'{part}Leakage']
        return {'base': {'rows': v[part][rows], 'columns': v[part]['floorArea'], 'values': v[part]['values']},
                'insulation': {'at': [float(r[1:]) for r in v[f'{part}Insulation']['insulation']],
                               'values': v[f'{part}Insulation']['values']},
                'leakage': {STAGES[s]: row for s, row in zip(leak['leakage'], leak['values'])}}

    def areas(v):
        if 'defaultArea' not in v:
            return None
        usual, share = v['defaultArea'], v['surfaceFactors']
        return {'floorAreas': usual['floorArea'], 'supply': usual['supply'], 'return': usual['return'],
                'supplyShare': dict(zip((STAGES[s] for s in share['leakage']), share['supply'])),
                'returnShare': dict(zip((STAGES[s] for s in share['leakage']), share['return']))}

    return {v['id']: {'heating': factor(v, 'heatLoss', 'outdoorF'), 'sensible': factor(v, 'sensible', 'outdoorF'),
                      'latent': {'base': {'rows': v['latent']['grains'], 'columns': v['latent']['floorArea'],
                                          'values': v['latent']['values']},
                                 'leakage': {STAGES[s]: x for s, x in zip(v['latentLeakage']['leakage'],
                                                                          v['latentLeakage']['values'])}},
                      'areas': areas(v)} for v in seven['variants']}


def engine(folder, target):
    files = {n: json.loads((folder / f'{n}.json').read_text()) for n in TABLES}
    for problem in compare(files):
        fail(problem)
    lab = lab_tables((Path.home() / LAB).read_text())
    for fix in json.loads((folder.parent / 'from-lab/corrections.json').read_text()):
        *outer, last = fix['at']
        row = lab[fix['table']]
        for index in outer:
            row = row[index]
        if row[last] != fix['was']:
            fail(f"{fix['table']} {fix['at']}: the lab's value is no longer {fix['was']}, so look at the correction again")
        row[last] = fix['now']
    rooms = {s['space']: {'winterAddF': s['winterAddF'], 'summerAddF': dict(zip(RANGES.values(), s['summerAddF']))}
             for s in files['4c-4e']['spaces']}
    attic = files['4c-4e']['encapsulatedAttic']
    body = {
        'glass': engine_glass(files['3'], lab), 'opaque': engine_opaque(files['4a']['constructions'], files['4b']),
        'spaces': {'garage': rooms['Garage 1'], 'garageUnderRooms': rooms['Garage 2'], 'sunroomClear': rooms['Sunroom 1'],
                   'sunroomSelective': rooms['Sunroom 2'],
                   'encapsulatedAttic': {season: {'at': attic[season]['outdoorF'], 'values': attic[season]['atticF']}
                                         for season in ('winter', 'summer')}},
        'air': engine_air(files['5a-5b'], files['5d-5e']), 'ducts': engine_ducts(files['7'])}
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(dumps(body))
    print(f'wrote {target}')


def main():
    common = subprocess.run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], capture_output=True, text=True,
                            cwd=Path(__file__).parent).stdout.strip()
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('command', choices=['build', 'check', 'engine'])
    parser.add_argument('--book', type=Path, default=Path(common).parent / '.private/loads/manual-j')
    parser.add_argument('--files', type=Path)
    options = parser.parse_args()
    if options.command == 'build':
        build(options.book)
    elif options.command == 'engine':
        engine(options.files or options.book / 'tables', options.book.parents[1] / 'fixtures/loads/tables.json')
    else:
        check(options.book, options.files or options.book / 'tables')


if __name__ == '__main__':
    main()
