"""Rewrite an HPXML house as a load-engine house (ts/products/loads/contract/src/house.ts), for comparison runs.

    python tools/loads/hpxml_house.py Smith_Residence out.json     one example house, by file name, or any HPXML path
    python tools/loads/hpxml_house.py all folder                   every example house that is not sealed

Writes {"house": ..., "substitutions": [...]}. A substitution names an input Manual J needs that the HPXML file
does not carry, and the value put in its place. Anything the file holds and the format cannot say stops the run.
"""

import json, math, sys
import xml.etree.ElementTree as ET
from pathlib import Path

from lab import EXAMPLES, fail, is_sealed

DIRECTIONS = {d: i * 45 for i, d in enumerate(
    ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'])}
INSIDE = ('conditioned space', 'basement - conditioned')
ROOFS = {'asphalt or fiberglass shingles': 'asphalt-shingle', 'slate or tile shingles': 'tile-slate-or-concrete'}
LEAKAGE = {'default not sealed': 'not-sealed', 'partially sealed': 'partially-sealed', 'default sealed': 'sealed',
           'notably sealed': 'notably-sealed', 'extremely sealed': 'extremely-sealed'}
TIGHTNESS = {'very tight': 'tight', 'tight': 'semi-tight', 'average': 'average', 'leaky': 'semi-loose',
             'very leaky': 'loose'}


class House:
    def __init__(self, path):
        self.root = ET.fromstring(path.read_text())
        for element in self.root.iter():
            element.tag = element.tag.rsplit('}', 1)[-1]
        self.substitutions = []
        self.buffers = {}

    def all(self, tag):
        return list(self.root.iter(tag))

    def one(self, tag):
        found = self.all(tag)
        return found[0] if found else None

    def substitute(self, subject, field, value):
        self.substitutions.append({'subject': subject, 'field': field, 'value': value})
        return value


def text(element, path, default=None):
    found = None if element is None else element.find(path)
    return default if found is None or found.text is None else found.text.strip()


def number(element, path, default=None):
    value = text(element, path)
    return default if value is None else float(value)


def identity(element):
    return element.find('SystemIdentifier').get('id')


def u_value(element):
    return 1 / number(element, 'Insulation/AssemblyEffectiveRValue')


def azimuth(house, element):
    degrees = number(element, 'Azimuth')
    if degrees is not None:
        return degrees % 360
    if text(element, 'Orientation') in DIRECTIONS:
        return float(DIRECTIONS[text(element, 'Orientation')])
    return house.substitute(identity(element), 'azimuthDegrees', 0.0)


def roof(house, location):
    found = next((r for r in house.all('Roof') if text(r, 'InteriorAdjacentTo') == location), None)
    return {'material': ROOFS[text(found, 'RoofType', 'asphalt or fiberglass shingles')],
            'color': text(found, 'RoofColor', 'dark'),
            'radiantBarrier': text(found, 'RadiantBarrier') == 'true'}


def buffer_space(house, location):
    if location in house.buffers:
        return location
    if location.startswith('attic'):
        covering = roof(house, location)
        space = {'kind': 'attic', 'venting': location.split(' - ')[1], 'roof': covering}
    elif location.startswith('crawlspace'):
        walls = [w for w in house.all('FoundationWall') if text(w, 'InteriorAdjacentTo') == location]
        known = number(walls[0], 'Insulation/AssemblyEffectiveRValue')
        space = {'kind': 'crawlspace', 'vented': location.endswith(' - vented'),
                 'wallInsulationRValue': house.substitute(location, 'wallInsulationRValue', 0.0 if not known or known < 4 else known)}
    elif location == 'garage':
        space = {'kind': 'garage', 'doorOpen': house.substitute(location, 'doorOpen', 'minutes-a-day'),
                 'underConditionedSpace': house.substitute(location, 'underConditionedSpace', False)}
    elif location in ('other housing unit', 'other multifamily buffer space'):
        like = location == 'other housing unit'
        space = {'kind': 'known-temperature', 'winterF': 70.0 if like else house.substitute(location, 'winterF', 50.0),
                 'summerF': 75.0 if like else house.substitute(location, 'summerF', 80.0)}
    else:
        fail(f'no buffer space for {location}')
    house.buffers[location] = {'id': location, **space}
    return location


def surfaces(house, room_of, radiant):
    rows = []

    def row(element, **fields):
        rows.append({'id': identity(element), 'roomId': room_of(element), **fields})

    for wall in house.all('Wall'):
        beyond = text(wall, 'ExteriorAdjacentTo')
        if text(wall, 'InteriorAdjacentTo') not in INSIDE:
            continue
        base = {'areaSquareFeet': number(wall, 'Area'), 'uValue': u_value(wall)}
        if beyond == 'outside':
            row(wall, kind='exterior-wall', **base, azimuthDegrees=azimuth(house, wall),
                massGroup=house.substitute(identity(wall), 'massGroup', 'B'), color=text(wall, 'Color', 'dark'))
        else:
            row(wall, kind='partition-wall', **base, bufferSpaceId=buffer_space(house, beyond),
                massGroup=house.substitute(identity(wall), 'massGroup', 'B'))
    for wall in house.all('FoundationWall'):
        if text(wall, 'InteriorAdjacentTo') not in INSIDE:
            continue
        beyond, area, height = text(wall, 'ExteriorAdjacentTo'), number(wall, 'Area'), number(wall, 'Height')
        depth = number(wall, 'DepthBelowGrade')
        if beyond == 'ground' or depth >= 2:
            row(wall, kind='below-grade-wall', azimuthDegrees=azimuth(house, wall), lengthFeet=area / height,
                heightFeet=height, depthBelowGradeFeet=depth,
                aboveGradeBufferSpaceId=None if beyond == 'ground' else buffer_space(house, beyond),
                aboveGradeUValue=u_value(wall), belowGradeUValue=u_value(wall),
                massGroup=house.substitute(identity(wall), 'massGroup', 'H'),
                color=house.substitute(identity(wall), 'color', 'medium'))
        else:
            row(wall, kind='partition-wall', areaSquareFeet=area, uValue=u_value(wall),
                bufferSpaceId=buffer_space(house, beyond),
                massGroup=house.substitute(identity(wall), 'massGroup', 'H'))
    for covering in house.all('Roof'):
        if text(covering, 'InteriorAdjacentTo') in INSIDE:
            row(covering, kind='roof-ceiling', areaSquareFeet=number(covering, 'Area'), uValue=u_value(covering),
                construction=house.substitute(identity(covering), 'construction', 'deck-on-joists'),
                insulationRValue=1 / u_value(covering), roof=roof(house, text(covering, 'InteriorAdjacentTo')))
    for floor in house.all('Floor'):
        if text(floor, 'InteriorAdjacentTo') not in INSIDE:
            continue
        beyond = text(floor, 'ExteriorAdjacentTo')
        base = {'areaSquareFeet': number(floor, 'Area'), 'uValue': u_value(floor)}
        if beyond == 'outside':
            row(floor, kind='floor-over-open-air', **base, radiantHeated=radiant)
            continue
        ceiling = beyond.startswith('attic') or text(floor, 'FloorOrCeiling') == 'ceiling'
        row(floor, kind='partition-ceiling' if ceiling else 'partition-floor', **base,
            bufferSpaceId=buffer_space(house, beyond), **({} if ceiling else {'radiantHeated': radiant}))
    for slab in house.all('Slab'):
        location = text(slab, 'InteriorAdjacentTo')
        if location not in INSIDE:
            continue
        area, edge = number(slab, 'Area'), 'PerimeterInsulation/Layer/'
        below = 'UnderSlabInsulation/Layer/'
        spans = text(slab, below + 'InsulationSpansEntireSlab') == 'true'
        width = house.substitute(identity(slab), 'shortestWidthFeet', area ** 0.5)
        depth = max([number(w, 'DepthBelowGrade') for w in house.all('FoundationWall')
                     if text(w, 'InteriorAdjacentTo') == location] or [0.0])
        row(slab, kind='basement-slab' if location == 'basement - conditioned' else 'slab-on-grade',
            areaSquareFeet=area, exposedPerimeterFeet=number(slab, 'ExposedPerimeter'),
            depthBelowGradeFeet=number(slab, 'DepthBelowGrade', depth), shortestWidthFeet=width,
            edgeInsulation={'rValue': number(slab, edge + 'NominalRValue', 0.0),
                            'depthFeet': number(slab, edge + 'InsulationDepth', 0.0)},
            underInsulation={'rValue': number(slab, below + 'NominalRValue', 0.0),
                             'widthFeet': width if spans else number(slab, below + 'InsulationWidth', 0.0)},
            radiantHeated=radiant)
    return rows


def shade(element):
    kind = text(element, 'InteriorShading/Type')
    if kind in (None, 'not present'):
        return None
    color, name = kind.split(' ')
    if name == 'blinds':
        slats = '45-degrees' if text(element, 'InteriorShading/BlindsSummerClosedOrOpen') == 'half open' else 'closed'
        return {'type': 'blinds', 'color': color, 'slats': slats}
    coverage = number(element, 'InteriorShading/SummerFractionCovered', 1.0)
    if name == 'curtains':
        return {'type': 'drapes', 'openness': {'dark': 'high', 'medium': 'average', 'light': 'low'}[color], 'coverage': coverage}
    return {'type': 'roller-shade', 'coverage': coverage,
            'fabric': {'dark': 'dark', 'medium': 'translucent', 'light': 'white'}[color]}


def openings(house, kept):
    rows = []
    for window in house.all('Window'):
        overhang, insects = window.find('Overhangs'), window.find('InsectScreen')
        screen = None if insects is None else {
            'kind': 'insect', 'side': {'interior': 'inside', 'exterior': 'outside'}[text(insects, 'Location')],
            'coverage': number(insects, 'SummerFractionCovered', 1.0)}
        if text(window, 'ExteriorShading/Type') == 'solar screens':
            screen = {'kind': 'sun', 'shadingCoefficient': house.substitute(identity(window), 'screen.shadingCoefficient', 0.25)}
        depth = number(overhang, 'Depth', 0.0)
        panes = {'single-pane': 1, 'double-pane': 2, 'triple-pane': 3}.get(text(window, 'GlassLayers'))
        rows.append({
            'id': identity(window), 'kind': 'window', 'surfaceId': window.find('AttachedToWall').get('idref'),
            'areaSquareFeet': number(window, 'Area'), 'uValue': number(window, 'UFactor'),
            'solarHeatGainCoefficient': number(window, 'SHGC'), 'internalShade': shade(window),
            'panes': panes or house.substitute(identity(window), 'panes', 2),
            'style': 'standard', 'ratedAsUnit': True, 'screen': screen,
            'overhang': None if depth == 0 else {
                'depthFeet': depth, 'aboveGlassTopFeet': number(overhang, 'DistanceToTopOfWindow'),
                'aboveGlassBottomFeet': number(overhang, 'DistanceToBottomOfWindow')}})
    for skylight in house.all('Skylight'):
        def part(name):
            area = number(skylight, f'extension/{name}/Area', 0.0)
            return None if area == 0 else {
                'areaSquareFeet': area, 'uValue': 1 / number(skylight, f'extension/{name}/AssemblyEffectiveRValue')}
        host = skylight.find('AttachedToFloor')
        covering = next(r for r in house.all('Roof') if identity(r) == skylight.find('AttachedToRoof').get('idref'))
        rows.append({
            'id': identity(skylight), 'kind': 'skylight',
            'surfaceId': (skylight.find('AttachedToRoof') if host is None else host).get('idref'),
            'areaSquareFeet': number(skylight, 'Area'), 'uValue': number(skylight, 'UFactor'),
            'solarHeatGainCoefficient': number(skylight, 'SHGC'), 'internalShade': shade(skylight),
            'panes': {'single-pane': 1, 'double-pane': 2, 'triple-pane': 3}.get(text(skylight, 'GlassLayers'))
            or house.substitute(identity(skylight), 'panes', 2),
            'azimuthDegrees': azimuth(house, skylight),
            'tiltDegrees': math.degrees(math.atan(number(covering, 'Pitch', 0.0) / 12)),
            'domed': text(skylight, 'GlassType') == 'dome', 'curb': part('Curb'), 'shaft': part('Shaft')})
    for door in house.all('Door'):
        rows.append({'id': identity(door), 'kind': 'door', 'surfaceId': door.find('AttachedToWall').get('idref'),
                     'areaSquareFeet': number(door, 'Area'), 'uValue': 1 / number(door, 'RValue')})
    return [row for row in rows if row['surfaceId'] in kept]


def ventilation(house, system):
    rows = []
    for fan in house.all('VentilationFan'):
        if text(fan, 'UsedForWholeBuildingVentilation') != 'true':
            continue
        hours, kind = number(fan, 'HoursInOperation', 24.0), text(fan, 'FanType')
        cfm = number(fan, 'RatedFlowRate') * hours / 24
        if hours < 24:
            house.substitute(identity(fan), 'cfm', f'{cfm:g}: the average over a day, {hours:g} h of running')
        exhausts = kind in ('exhaust only', 'balanced', 'heat recovery ventilator', 'energy recovery ventilator')
        supplies = kind != 'exhaust only'
        total = number(fan, 'AdjustedTotalRecoveryEfficiency', number(fan, 'TotalRecoveryEfficiency', 0.0))
        sensible = number(fan, 'AdjustedSensibleRecoveryEfficiency', number(fan, 'SensibleRecoveryEfficiency', 0.0))
        latent = house.substitute(identity(fan), 'recovery.coolingLatent', total) if total else 0.0
        rows.append({'id': identity(fan), 'exhaustCfm': cfm if exhausts else 0.0,
                     'supply': {'kind': 'return-duct', 'systemId': system, 'cfm': cfm} if supplies else {'kind': 'none'},
                     'recovery': {'heatingSensible': sensible, 'coolingSensible': sensible, 'coolingLatent': latent}})
    return rows


def ducts(house):
    table = house.one('DefaultTableDuctLoad')
    if table is None:
        if house.one('AirDistribution') is not None:
            house.substitute('ducts', 'ducts', 'none: the file describes ducts for a method Manual J does not use')
        return []
    supply, back = number(table, 'SupplySurfaceArea'), number(table, 'ReturnSurfaceArea')
    leakage, lookup = LEAKAGE[text(table, 'LeakageLevel')], number(table, 'LookupFloorArea')
    extent = {'kind': 'share', 'share': number(table, 'DSF', 1.0)} if supply is None else {
        'kind': 'areas', 'supplySquareFeet': supply, 'returnSquareFeet': back}
    if leakage in ('notably-sealed', 'extremely-sealed'):
        house.substitute('ducts', 'leakageTested', True)
    return [{'table': text(table, 'TableNumber'), 'lookupFloorAreaSquareFeet': {'heating': lookup, 'cooling': lookup},
             'insulationRValue': number(table, 'InsulationRValue'), 'leakage': leakage, 'leakageTested': True,
             'extent': extent}]


def infiltration(house):
    measured = house.one('AirInfiltrationMeasurement')
    area = number(measured, 'EffectiveLeakageArea')
    description = text(measured, 'LeakinessDescription')
    if area is None and description is None:
        fail('no leakage area or tightness')
    site = house.one('Site')
    shielding = number(house.one('HVACSizingControl'), 'ManualJInputs/InfiltrationShieldingClass')
    if shielding is None:
        shielding = 4 + {'well-shielded': 1, 'exposed': -1}.get(text(site, 'ShieldingofHome'), 0) \
                      + {'urban': 1, 'rural': -1}.get(text(site, 'SiteType'), 0)
        house.substitute('infiltration', 'shieldingClass', shielding)
    stories = int(number(house.one('BuildingConstruction'), 'NumberofConditionedFloorsAboveGrade', 1.0))
    return {'storiesAboveGrade': stories,
            'exposures': 'one-or-two' if 'apartment' in (
                text(house.one('BuildingConstruction'), 'ResidentialFacilityType') or '') else 'three-or-four',
            'shieldingClass': int(shielding), 'winterWindMph': 15.0, 'summerWindMph': 7.5,
            'leakage': {'kind': 'leakage-area', 'at4PascalsSquareInches': area} if area else
            {'kind': 'tightness', 'tightness': TIGHTNESS[description], 'fireplaces': []}}


def rewrite(path):
    house = House(path)
    design, site = house.one('HVACSizingControl').find('ManualJInputs'), house.one('Site')
    spaces, system = house.all('Space'), 'system'
    conditioned = number(house.one('BuildingConstruction'), 'ConditionedFloorArea')
    volume = number(house.one('BuildingConstruction'), 'ConditionedBuildingVolume',
                    conditioned * number(house.one('BuildingConstruction'), 'AverageCeilingHeight', 8.0))
    named = [(identity(s), number(s, 'FloorArea'), s) for s in spaces] or [('house', conditioned, None)]
    if not spaces:
        house.substitute('house', 'rooms', 'one room for the whole house: the file declares none')
    house.substitute('rooms', 'volumeAboveGradeCubicFeet', 'house volume split by floor area')
    inputs = [None if s is None else s.find('extension/ManualJInputs') for _, _, s in named]
    peaks = {text(i, 'FenestrationLoadProcedure', 'standard') for i in inputs if i is not None} or {'standard'}
    if len(peaks) > 1:
        fail(f'rooms of one system use different glass procedures: {sorted(peaks)}')

    bedrooms = number(house.one('BuildingConstruction'), 'NumberofBedrooms')
    people = number(design, 'NumberofOccupants')
    if people is None and not any(number(i, 'NumberofOccupants') is not None for i in inputs):
        people = house.substitute('house', 'occupants', bedrooms + 1)

    def by_room(index, total, own):
        if any(i is not None and number(i, own) is not None for i in inputs):
            return number(inputs[index], own, 0.0)
        whole = people if own == 'NumberofOccupants' else number(design, total, 0.0)
        part = whole * named[index][1] / sum(a for _, a, _ in named)
        step = 100 if own == 'NumberofOccupants' else 1
        return math.floor(part * step + 0.5) / step if spaces else part

    rooms = [{'id': name, 'name': name, 'zoneId': 'zone', 'heated': True, 'cooled': True, 'floorAreaSquareFeet': area,
              'volumeAboveGradeCubicFeet': volume * area / conditioned, 'volumeBelowGradeCubicFeet': 0.0,
              'occupants': by_room(n, 'NumberofOccupants', 'NumberofOccupants'),
              'applianceSensibleBtuh': by_room(n, 'InternalLoadsSensible', 'InternalLoadsSensible'),
              'applianceLatentBtuh': by_room(n, 'InternalLoadsLatent', 'InternalLoadsLatent')}
             for n, (name, area, _) in enumerate(named)]

    def room_of(element):
        attached = element.find('AttachedToSpace')
        if attached is None and spaces:
            fail(f'{identity(element)} names no space')
        return attached.get('idref') if spaces else 'house'

    radiant = any(text(p, '.') == 'radiant floor' for p in house.all('ElectricDistribution'))
    if radiant:
        house.substitute('floors', 'radiantHeated', 'every floor: the file marks the system, not the floors')
    rows = surfaces(house, room_of, radiant)
    moisture = text(site, 'Soil/MoistureType')
    sand = text(site, 'Soil/SoilType') == 'sand'
    return {'house': {
        'conditions': {
            'latitudeDegrees': number(site, 'GeoLocation/Latitude'), 'elevationFeet': number(site, 'Elevation'),
            'soil': {'texture': 'light' if sand else house.substitute('site', 'soil.texture', 'heavy'),
                     'moisture': moisture or house.substitute('site', 'soil.moisture', 'wet')},
            'heating': {'outdoorF': number(design, 'HeatingDesignTemperature'),
                        'indoorF': number(design, 'HeatingSetpoint', 70.0)},
            'cooling': {'outdoorF': number(design, 'CoolingDesignTemperature'),
                        'indoorF': number(design, 'CoolingSetpoint', 75.0),
                        'grainsDifference': number(design, 'HumidityDifference'),
                        'dailyRange': text(design, 'DailyTemperatureRange')}},
        'systems': [{'id': system, 'name': system, 'coolingControl': 'zoned' if peaks == {'peak'} else 'single-zone',
                     'ducts': ducts(house),
                     'blowerHeatBtuh': number(house.one('AirDistribution'), 'extension/ManualJInputs/BlowerFanHeatBtuh', 0.0),
                     'pipeLossBtuh': number(house.one('HydronicDistribution'), 'extension/ManualJInputs/HotWaterPipingBtuh', 0.0),
                     'humidificationBtuh': 0.0, 'moistureMigrationBtuh': 0.0}],
        'zones': [{'id': 'zone', 'name': 'zone', 'systemId': system}],
        'rooms': rooms, 'surfaces': rows, 'openings': openings(house, {row['id'] for row in rows}),
        'bufferSpaces': list(house.buffers.values()), 'infiltration': infiltration(house),
        'ventilation': ventilation(house, system)}, 'substitutions': house.substitutions}


if __name__ == '__main__':
    if len(sys.argv) != 3:
        fail(__doc__)
    source, out = Path(sys.argv[1]), Path(sys.argv[2])
    if sys.argv[1] == 'all':
        out.mkdir(parents=True, exist_ok=True)
        for example in EXAMPLES.glob('*.xml'):
            if not is_sealed(example.stem):
                (out / f'{example.stem}.json').write_text(json.dumps(rewrite(example), indent=1))
    else:
        out.write_text(json.dumps(rewrite(source if source.suffix == '.xml' else EXAMPLES / f'{source}.xml'), indent=1))
