"""Run the open-source OpenStudio-HPXML Manual J calculation as a comparison program.

    python tools/loads/lab.py run all                    all example houses that ship with it
    python tools/loads/lab.py run Vatilo_Residence       one example house, by file name
    python tools/loads/lab.py run path/to/house.xml      any HPXML file
    python tools/loads/lab.py check                      compare saved block loads with upstream's own stored results

Options: --out <folder> for the results, --jobs <n> for houses run at once. Linux x86_64, Ubuntu 24.04. No sudo.

The first run downloads OpenStudio (about 400 MB, checked against its published SHA-256) and the pinned
upstream source into ~/.cache/pe-loads. Later runs reuse both and need no network. Upstream's calculation
code is never edited: a run stops if any tracked file in that clone has changed.

Results go to .private/loads/lab/<house>.json in the main checkout, which git ignores. Houses held back as a
sealed test set go to .private/loads/lab/sealed/, and `check` names their differences without the numbers.
Never commit results, upstream source or Manual J table values: this repo is public.

Every upstream output file is rounded to 1 Btu/h, so a small Ruby driver watches the calculation and saves the
unrounded numbers it holds in memory. Each run then rounds them and requires a match with every load, glass
curve and surface row in upstream's own output files. A null load is one the engine does not calculate; `notReported` in
each file says why. Loads are Btu/h, temperatures F, areas ft2, lengths ft, airflows cfm.

To run upstream's own Manual J tests after a first run (this prints sealed answers if a test fails):
    cd ~/.cache/pe-loads/OpenStudio-HPXML-<commit>
    ~/.cache/pe-loads/OpenStudio-<version>/usr/local/openstudio-*/bin/openstudio \
        HPXMLtoOpenStudio/tests/test_hvac_sizing.rb --name=/test_manual_j/
"""

import argparse, csv, hashlib, json, math, os, shutil, subprocess, sys, tempfile, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

COMMIT = '81ec1b861f392f12be1bd0f18f416468bcbfc2eb'
SOURCE_URL = 'https://github.com/NatLabRockies/OpenStudio-HPXML.git'
OS_VERSION = '3.11.0'
OS_NAME = f'OpenStudio-{OS_VERSION}+241b8abb4d-Ubuntu-24.04-x86_64'
OS_URL = f'https://github.com/NatLabRockies/OpenStudio/releases/download/v{OS_VERSION}/{OS_NAME.replace("+", "%2B")}.tar.gz'
OS_SHA256 = '69456da262a4c2c11e6d12b554e27d4fb1947850bb219f987d7b2d0d84893fc7'

CACHE = Path.home() / '.cache' / 'pe-loads'
CLONE = CACHE / f'OpenStudio-HPXML-{COMMIT[:9]}'
OPENSTUDIO = CACHE / f'OpenStudio-{OS_VERSION}'
EXAMPLES = CLONE / 'workflow' / 'tests' / 'ACCA_Examples'
STORED = CLONE / 'workflow' / 'tests' / 'base_results' / 'results_acca_hvac.csv'
SEALED = ('Walker', 'Cobb', 'Bell')

# Our component name -> upstream's report name.
HEATING = {'total': 'Total', 'ducts': 'Ducts', 'windows': 'Windows', 'skylights': 'Skylights', 'doors': 'Doors',
           'walls': 'Walls', 'roofs': 'Roofs', 'floors': 'Floors', 'slabs': 'Slabs', 'ceilings': 'Ceilings',
           'infiltration': 'Infiltration', 'ventilation': 'Ventilation', 'piping': 'Piping'}
SENSIBLE = {**{k: v for k, v in HEATING.items() if k != 'piping'}, 'internalGains': 'Internal Gains',
            'blowerHeat': 'Blower Heat', 'aedExcursion': 'AED Excursion'}
LATENT = {k: SENSIBLE[k] for k in ('total', 'ducts', 'infiltration', 'ventilation', 'internalGains')}
PARTS = {'heating': ('Heating', HEATING), 'coolingSensible': ('Cooling Sensible', SENSIBLE),
         'coolingLatent': ('Cooling Latent', LATENT)}

DRIVER = r"""
require 'openstudio'
require 'json'
clone, hpxml_path, work_dir = ARGV
require File.join(clone, 'HPXMLtoOpenStudio', 'measure.rb')

module Watch
  @seen = Hash.new { |h, k| h[k] = [] }
  def self.seen = @seen

  def process_site_calcs_and_design_temps(mj, *rest)
    super.tap { Watch.seen[:mj] << mj }
  end

  def aggregate_zone_loads_to_bldg(*args)
    super.tap { |loads| Watch.seen[:block] << loads }
  end

  def append_detailed_output(format, bldg, zones, spaces, rows)
    super.tap { Watch.seen[:houses] << Watch.house(bldg, zones, spaces) }
  end

  HEAT = { total: :Heat_Tot, ducts: :Heat_Ducts, windows: :Heat_Windows, skylights: :Heat_Skylights,
           doors: :Heat_Doors, walls: :Heat_Walls, roofs: :Heat_Roofs, floors: :Heat_Floors, slabs: :Heat_Slabs,
           ceilings: :Heat_Ceilings, infiltration: :Heat_Infil, ventilation: :Heat_Vent, piping: :Heat_Piping }
  SENS = { total: :Cool_Sens, ducts: :Cool_Ducts_Sens, windows: :Cool_Windows, skylights: :Cool_Skylights,
           doors: :Cool_Doors, walls: :Cool_Walls, roofs: :Cool_Roofs, floors: :Cool_Floors, slabs: :Cool_Slabs,
           ceilings: :Cool_Ceilings, infiltration: :Cool_Infil_Sens, ventilation: :Cool_Vent_Sens,
           internalGains: :Cool_IntGains_Sens, blowerHeat: :Cool_BlowerHeat, aedExcursion: :Cool_AEDExcursion }
  LAT = { total: :Cool_Lat, ducts: :Cool_Ducts_Lat, infiltration: :Cool_Infil_Lat, ventilation: :Cool_Vent_Lat,
          internalGains: :Cool_IntGains_Lat }
  ROOM_LACKS = [:Heat_Vent, :Heat_Piping, :Cool_Vent_Sens, :Cool_BlowerHeat] + LAT.values

  def self.loads(values, lacks = [])
    pick = ->(map) { map.transform_values { |attr| lacks.include?(attr) ? nil : values.send(attr) } }
    { heating: pick.(HEAT), coolingSensible: pick.(SENS), coolingLatent: pick.(LAT),
      glassByHour: values.HourlyFenestrationLoads.dup }
  end

  def self.house(bldg, zones, spaces)
    room_of = {}
    spaces.each_key { |space| (space.surfaces + space.subsurfaces).each { |s| room_of[s.id] = space.id } }
    surfaces = (bldg.surfaces + bldg.subsurfaces).flat_map do |s|
      s.additional_properties.to_h.select { |name, _| name.to_s.start_with?('detailed_output_values_') }.map do |name, v|
        raw = v.raw
        { id: s.id, kind: name.to_s.delete_prefix('detailed_output_values_'), room: room_of[s.id],
          orientation: s.respond_to?(:orientation) ? s.orientation : nil,
          area: raw[:area], length: raw[:length], heatingHtm: raw[:heat_htm], coolingHtm: raw[:cool_htm],
          heating: raw[:heat_load], coolingSensible: raw[:cool_load_sens] }
      end
    end
    site = bldg.additional_properties
    inputs = bldg.header.class::ATTRS.grep(/\Amanualj_(?!.*_isdefaulted\z)/)
    { site: { latitude: bldg.latitude, elevation: bldg.elevation },
      header: inputs.to_h { |a| [a, bldg.header.send(a)] },
      defaulted: inputs.select { |a| bldg.header.send("#{a}_isdefaulted") },
      airflow: { infiltrationHeating: site.infil_heat_cfm, infiltrationCooling: site.infil_cool_cfm,
                 ventilationHeating: site.vent_heat_cfm, ventilationCooling: site.vent_cool_cfm },
      zones: zones.reject { |z, _| z.id.start_with?(Constants::AutomaticallyAdded) }
                  .map { |z, v| { id: z.id }.merge(loads(v)) },
      rooms: spaces.map do |s, v|
        { id: s.id, zone: s.zone.id, glassProcedure: s.fenestration_load_procedure,
          exposedWallRatio: s.additional_properties.wall_area_ratio }.merge(loads(v, ROOM_LACKS))
      end,
      surfaces: surfaces, aboveGradeVolume: bldg.above_grade_conditioned_volume,
      walls: (bldg.walls + bldg.rim_joists + bldg.foundation_walls).select(&:is_thermal_boundary).map do |w|
        { id: w.id, massGroup: MASS_GROUPS.fetch(HVACSizing.get_ashrae_wall_group(w)),
          absorptance: w.is_a?(HPXML::FoundationWall) ? nil : w.solar_absorptance }
      end }
  end

  MASS_GROUPS = %w[G F-G F E-F E D-E D C-D C B-C B].zip('A'..'K').to_h
end
HVACSizing.singleton_class.prepend(Watch)
DetailedOutputValues.prepend(Module.new do
  attr_reader :raw

  def initialize(**raw)
    @raw = raw
    super
  end
end)

measure = HPXMLToOpenStudio.new
model = OpenStudio::Model::Model.new
runner = OpenStudio::Measure::OSRunner.new(OpenStudio::WorkflowJSON.new)
wanted = { 'hpxml_path' => hpxml_path, 'output_dir' => work_dir, 'output_format' => 'json' }
arguments = OpenStudio::Measure.convertOSArgumentVectorToMap(measure.arguments(model))
wanted.each do |name, value|
  argument = arguments[name].clone
  argument.setValue(value) || abort("Refused argument #{name}")
  arguments[name] = argument
end
measure.run(model, runner, arguments)
unless runner.result.value.valueName == 'Success'
  abort(runner.result.stepErrors.to_a.join("\n"))
end
seen = Watch.seen
counts = seen.transform_values(&:size)
abort("Expected one sizing pass for one dwelling, saw #{counts}") unless counts == { mj: 1, block: 1, houses: 1 }
mj = seen[:mj][0]
house = seen[:houses][0]
house[:block] = Watch.loads(seen[:block][0])
house[:warnings] = runner.result.stepWarnings.to_a
house[:mj] = { heatingTemperatureDifference: mj.htd, coolingTemperatureDifference: mj.ctd,
               altitudeFactor: mj.acf, groundConductivity: mj.ground_conductivity,
               coolingIndoorWetbulb: mj.cool_indoor_wetbulb, coolingOutdoorWetbulb: mj.cool_outdoor_wetbulb,
               heatingTemperatureByLocation: mj.heat_design_temps,
               coolingTemperatureByLocation: mj.cool_design_temps }
File.write(File.join(work_dir, 'lab.json'), JSON.generate(house))
"""


def fail(message):
    sys.exit(f'lab: {message}')


def git(*args):
    return subprocess.run(['git', *args], check=True, capture_output=True, text=True).stdout.strip()


def setup():
    """Fetch what is missing, check the pinned source, and return the openstudio program."""
    CACHE.mkdir(parents=True, exist_ok=True)
    if not OPENSTUDIO.exists():
        with tempfile.TemporaryDirectory(dir=CACHE, prefix='.fetch-') as tmp:
            archive, unpacked = Path(tmp, 'openstudio.tar.gz'), Path(tmp, 'unpacked')
            print(f'downloading OpenStudio {OS_VERSION}', flush=True)
            urllib.request.urlretrieve(OS_URL, archive)
            with archive.open('rb') as file:
                digest = hashlib.file_digest(file, 'sha256').hexdigest()
            if digest != OS_SHA256:
                fail(f'OpenStudio archive has SHA-256 {digest}, expected {OS_SHA256}')
            unpacked.mkdir()
            subprocess.run(['tar', '-xzf', archive, '-C', unpacked, '--strip-components=1',
                            '--warning=no-unknown-keyword'], check=True)
            unpacked.rename(OPENSTUDIO)
    if not CLONE.exists():
        with tempfile.TemporaryDirectory(dir=CACHE, prefix='.fetch-') as tmp:
            source = Path(tmp, 'source')
            print(f'fetching OpenStudio-HPXML {COMMIT[:9]}', flush=True)
            git('init', '-q', str(source))
            git('-C', str(source), 'fetch', '-q', '--depth', '1', SOURCE_URL, COMMIT)
            git('-C', str(source), 'checkout', '-q', '--detach', COMMIT)
            source.rename(CLONE)
    if git('-C', str(CLONE), 'rev-parse', 'HEAD') != COMMIT:
        fail(f'{CLONE} is not at {COMMIT}')
    if changed := git('-C', str(CLONE), 'status', '--porcelain', '--untracked-files=no'):
        fail(f'the upstream clone was edited; restore it before trusting a result:\n{changed}')
    programs = list(OPENSTUDIO.glob('usr/local/openstudio-*/bin/openstudio'))
    if len(programs) != 1:
        fail(f'expected one openstudio program under {OPENSTUDIO}, found {len(programs)}')
    return programs[0]


def is_sealed(name):
    return name.startswith(SEALED)


def results_folder():
    main_checkout = git('-C', str(Path(__file__).parent), 'rev-parse', '--path-format=absolute', '--git-common-dir')
    return Path(main_checkout).parent / '.private' / 'loads' / 'lab'


def result_path(out, name):
    return out / ('sealed' if is_sealed(name) else '') / f'{name}.json'


def rounded(value):
    """Ruby's Float#round: halves go away from zero, where Python's go to even."""
    return int(math.copysign(math.floor(abs(value) + 0.5), value))


def report_rows(loads):
    """One block, zone or room as upstream report names -> unrounded values."""
    return {f'{heading}: {label} (Btu/h)': loads[part][key]
            for part, (heading, names) in PARTS.items() for key, label in names.items()}


def assert_matches_engine(result, work):
    """Every load, curve and surface row in the engine's own rounded output must equal ours after rounding."""
    annual = json.loads((work / 'results_annual.json').read_text())
    details = json.loads((work / 'results_design_load_details.json').read_text())
    ours = {('HVAC Design Load', k): v for k, v in report_rows(result['block']).items()}
    for group, places in (('HVAC Zone Design Load', result['zones']), ('HVAC Space Design Load', result['rooms'])):
        ours |= {(group, f"{p['id']}: {k}"): v for p in places for k, v in report_rows(p).items()}
    theirs = {(g, k): v for g in ('HVAC Design Load', 'HVAC Zone Design Load', 'HVAC Space Design Load')
              for k, v in annual.get(g, {}).items()}

    for title, rows in details.items():
        if title.endswith('AED Curve'):
            places = result['zones'] + result['rooms'] if result['zones'] else [result['block']]
            theirs |= {('curve', i, h): v for i, row in enumerate(rows.values()) for h, v in enumerate(row.values())}
            ours |= {('curve', i, h): v for i, p in enumerate(places) for h, v in enumerate(p['glassByHour'])}
        if title.endswith('Summary'):
            for name, row in rows.items():
                if ': ' in name:
                    theirs |= {('htm', name, k): round(v * 100) for k, v in row.items() if k.endswith('HTM')}
    columns = {'heating': 'Heating (Btuh)', 'coolingSensible': 'Cooling Sensible (Btuh)'}
    for s in result['surfaces']:
        name = f"{s['kind'].replace('_', ' ').title()}: {s['id']}"
        for key, label in (('heatingHtm', 'Heating HTM'), ('coolingHtm', 'Cooling HTM')):
            ours['htm', name, label] = s[key] * 100
        for title, rows in details.items():
            if name in rows and title.endswith('Loads'):
                for key, label in columns.items():
                    theirs['surface', title, name, label] = rows[name][label]
                    ours['surface', title, name, label] = s[key]
    if not any(k[0] == 'curve' for k in theirs) or not any(k[0] == 'htm' for k in theirs):
        fail('the engine wrote no glass curve or no surface rows to check against')
    wrong = [k for k, v in theirs.items() if ours.get(k) is None or rounded(ours[k]) != v]
    if wrong:
        fail(f"{result['house']}: captured values disagree with the engine's own output at {wrong[:5]}")
    return len(theirs)


def normalize(name, source, raw):
    def camel(attr):
        first, *rest = attr.removeprefix('manualj_').split('_')
        return first + ''.join(word.capitalize() for word in rest)

    not_reported = {
        'rooms.coolingLatent': 'the engine calculates latent load for zones and the block only',
        'rooms.*.ventilation': 'the engine assigns ventilation to zones only',
        'rooms.heating.piping': 'the engine assigns piping loss to zones only',
        'rooms.coolingSensible.blowerHeat': 'the engine assigns blower heat to zones only',
        'rooms.airflow': 'not calculated',
        'surfaces.glassByHour': 'hourly glass load is kept per room, not per window or skylight',
        'aedLimit': 'the hourly average and the limit line are local to one function; only the excursion comes out',
        'tableFactors': 'U-values, glass factors and duct table factors are used but not reported',
    }
    if not raw['zones']:
        not_reported['zones'] = not_reported['rooms'] = 'this house file declares none; the engine reports the block only'
    return {
        'house': name,
        'source': {'engine': 'OpenStudio-HPXML', 'commit': COMMIT, 'openstudio': OS_VERSION,
                   'inputSha256': hashlib.sha256(source.read_bytes()).hexdigest()},
        'design': {**raw['site'], 'inputs': {camel(k): v for k, v in raw['header'].items()},
                   'inputsDefaultedByEngine': [camel(a) for a in raw['defaulted']],
                   **raw['mj'], 'airflow': raw['airflow']},
        'glassHours': list(range(8, 20)),
        'block': raw['block'],
        'zones': raw['zones'],
        'rooms': raw['rooms'],
        'surfaces': raw['surfaces'],
        'construction': {'walls': {w.pop('id'): w for w in raw['walls']}, 'aboveGradeVolume': raw['aboveGradeVolume']},
        'notReported': not_reported,
        'warnings': raw['warnings'],
    }


def run_house(openstudio, source, out):
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix='pe-loads-') as tmp:
        work = Path(tmp)
        driver = work / 'driver.rb'
        driver.write_text(DRIVER)
        done = subprocess.run([openstudio, driver, CLONE, source, work], cwd=work, capture_output=True, text=True)
        if done.returncode or not (work / 'lab.json').exists():
            fail(f'{source.name} failed:\n{(done.stdout + done.stderr)[-3000:]}')
        result = normalize(source.stem, source, json.loads((work / 'lab.json').read_text()))
        checked = assert_matches_engine(result, work)
    target = result_path(out, source.stem)
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_suffix('.partial')
    partial.write_text(json.dumps(result, indent=2) + '\n')
    os.replace(partial, target)
    print(f'{source.stem}: {time.monotonic() - started:.1f} s, {checked} engine values matched -> {target}', flush=True)


def run(args):
    openstudio = setup()
    if args.houses == ['all']:
        sources = sorted(EXAMPLES.glob('*.xml'))
    else:
        sources = [p.resolve() if (p := Path(h)).suffix == '.xml' else EXAMPLES / f'{h}.xml' for h in args.houses]
    if missing := [str(s) for s in sources if not s.is_file()]:
        fail(f'no such house: {", ".join(missing)}')
    with ThreadPoolExecutor(args.jobs) as pool:
        list(pool.map(lambda s: run_house(openstudio, s, args.out), sources))


def check(args):
    setup()
    with STORED.open(newline='') as file:
        stored = {row.pop('HPXML').removesuffix('.xml'): row for row in csv.DictReader(file)}
    compared, differences, missing = 0, 0, []
    for name, row in stored.items():
        path = result_path(args.out, name)
        if not path.exists():
            missing.append(name)
            continue
        ours = report_rows(json.loads(path.read_text())['block'])
        columns = {c: float(v) for c, v in row.items() if c.startswith('HVAC Design Load: ')}
        if {f'HVAC Design Load: {k}' for k in ours} != set(columns):
            fail('the stored results do not have the columns this script expects')
        for column, value in columns.items():
            compared += 1
            mine = rounded(ours[column.removeprefix('HVAC Design Load: ')])
            if mine != value:
                differences += 1
                print(f'{name}, {column}: ' + ('differs (sealed)' if is_sealed(name) else f'stored {value:g}, ours {mine}'))
    print(f'{len(stored) - len(missing)} of {len(stored)} houses, {compared} block values compared, {differences} differ')
    if missing:
        fail(f'no saved result for {", ".join(missing)}')
    return 1 if differences else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(required=True)
    for name, action in (('run', run), ('check', check)):
        command = commands.add_parser(name)
        command.set_defaults(action=action)
        command.add_argument('--out', type=lambda p: Path(p).resolve(), default=results_folder())
        if name == 'run':
            command.add_argument('houses', nargs='+')
            command.add_argument('--jobs', type=int, default=min(8, os.cpu_count()))
    args = parser.parse_args()
    return args.action(args)


if __name__ == '__main__':
    sys.exit(main())
