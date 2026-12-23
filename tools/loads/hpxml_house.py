"""Rewrite an HPXML house as a load-engine house (ts/products/loads/contract/src/house.ts), for comparison runs.

    python tools/loads/hpxml_house.py Smith_Residence out.json     one example house, by file name, or any HPXML path
    python tools/loads/hpxml_house.py all folder                   every example house

Writes {"house": ..., "substitutions": [...]}. A substitution names an input Manual J needs that the HPXML file
does not carry, and the value put in its place. Anything the file holds and the format cannot say stops the run.

Manual J picks a wall's mass group, colour and buried U-value from its construction, which HPXML describes in its own
words. The lab's program reads those words, so run `lab.py run` on the house first: this file takes them from its result.
"""

import json, math, sys
import xml.etree.ElementTree as ET
from pathlib import Path

from lab import EXAMPLES, fail, results_folder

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
        result = results_folder() / f'{path.stem}.json'
        if not result.exists():
            fail(f'{result} is missing: run lab.py on this house first')
        self.lab = json.loads(result.read_text())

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
    seen = next((r['orientation'] for r in house.lab['surfaces'] if r['id'] == identity(element)), None)
    return house.substitute(identity(element), 'azimuthDegrees', float(DIRECTIONS.get(seen, 0)))


def wall_kind(house, wall):
    walls = house.lab['construction']['walls']
    known = walls.get(identity(wall))
    if known is None:
        known = next(iter(walls.values()))
        house.substitute(identity(wall), 'massGroup', known['massGroup'])
    absorbs = known['absorptance']
    color = 'medium' if absorbs is None else 'light' if absorbs <= 0.5 else 'medium' if absorbs <= 0.75 else 'dark'
    return {'massGroup': known['massGroup'], 'color': color}


def grade_u_values(house, wall):
    rows = {r['kind']: r['heatingHtm'] for r in house.lab['surfaces'] if r['id'] == identity(wall)}
    difference = house.lab['design']['heatingTemperatureDifference']
    buried = rows['below_grade_walls'] / difference if 'below_grade_walls' in rows else u_value(wall)
    outside = text(wall, 'ExteriorAdjacentTo') == 'ground' and 'above_grade_walls' in rows
    return {'aboveGradeUValue': rows['above_grade_walls'] / difference if outside else u_value(wall) if
            wall.find('Insulation/AssemblyEffectiveRValue') is not None else buried, 'belowGradeUValue': buried}


def shortest_side(house, location):
    sides = {}
    for wall in house.all('FoundationWall'):
        if text(wall, 'InteriorAdjacentTo') == location:
            side = azimuth(house, wall)
            sides[side] = sides.get(side, 0) + number(wall, 'Length', number(wall, 'Area') / number(wall, 'Height'))
    return min(sides.values()) if sides else None


def roof(house, location):
    found = next((r for r in house.all('Roof') if text(r, 'InteriorAdjacentTo') == location), None)
    return {'material': ROOFS[text(found, 'RoofType', 'asphalt or fiberglass shingles')],
            'color': text(found, 'RoofColor', 'dark')}


def buffer_space(house, location):
    if location in house.buffers:
        return location
    if location.startswith('attic'):
        barrier = any(text(r, 'RadiantBarrier') == 'true' for r in house.all('Roof') if text(r, 'InteriorAdjacentTo') == location)
        space = {'kind': 'attic', 'venting': location.split(' - ')[1], 'roof': roof(house, location), 'radiantBarrier': barrier}
    elif location.startswith('crawlspace'):
        walls = [w for w in house.all('FoundationWall') if text(w, 'InteriorAdjacentTo') == location]
        known = number(walls[0], 'Insulation/AssemblyEffectiveRValue')
        space = {'kind': 'crawlspace', 'vented': location.endswith(' - vented'),
                 'wallUValue': 1 / known if known else house.substitute(location, 'wallUValue', 0.6)}
    elif location == 'garage':
        space = {'kind': 'garage', 'doorOpen': house.substitute(location, 'doorOpen', 'minutes-a-day')}
    elif location in ('other housing unit', 'other multifamily buffer space'):
        like = location == 'other housing unit'
        space = {'kind': 'known-temperature', 'winterF': 70.0 if like else house.substitute(location, 'winterF', 50.0),
                 'summerF': 75.0 if like else house.substitute(location, 'summerF', 80.0)}
    else:
        fail(f'no buffer space for {location}')
    house.buffers[location] = {'id': location, **space}
    return location


def board(extent, r_value, feet):
    return {'rValue': r_value, extent: feet} if r_value and feet else None


def surfaces(house, room_of, radiant):
    rows = []

    def row(element, **fields):
        rows.append({'id': identity(element), 'roomId': room_of(element), **fields})

    def shared(element, beyond):
        found = beyond == 'other housing unit' and house.all('Space') and element.find('AttachedToSpace') is None
        if found:
            house.substitute(identity(element), 'surface', 'left out: it names no room, and the home beyond is as warm')
        return found

    for wall in house.all('Wall'):
        beyond = text(wall, 'ExteriorAdjacentTo')
        if text(wall, 'InteriorAdjacentTo') not in INSIDE:
            continue
        if shared(wall, beyond):
            continue
        base = {'areaSquareFeet': number(wall, 'Area'), 'uValue': u_value(wall)}
        if beyond == 'outside':
            row(wall, kind='exterior-wall', **base, azimuthDegrees=azimuth(house, wall), **wall_kind(house, wall))
        else:
            row(wall, kind='partition-wall', **base, bufferSpaceId=buffer_space(house, beyond),
                massGroup=wall_kind(house, wall)['massGroup'])
    for wall in house.all('FoundationWall'):
        if text(wall, 'InteriorAdjacentTo') not in INSIDE:
            continue
        beyond, area, height = text(wall, 'ExteriorAdjacentTo'), number(wall, 'Area'), number(wall, 'Height')
        depth = number(wall, 'DepthBelowGrade')
        if beyond == 'ground' or depth >= 2:
            row(wall, kind='below-grade-wall', azimuthDegrees=azimuth(house, wall), lengthFeet=area / height,
                heightFeet=height, depthBelowGradeFeet=depth,
                aboveGradeBufferSpaceId=None if beyond == 'ground' else buffer_space(house, beyond),
                **grade_u_values(house, wall), **wall_kind(house, wall))
        else:
            row(wall, kind='partition-wall', areaSquareFeet=area, uValue=u_value(wall),
                bufferSpaceId=buffer_space(house, beyond),
                massGroup=wall_kind(house, wall)['massGroup'])
    for covering in house.all('Roof'):
        if text(covering, 'InteriorAdjacentTo') in INSIDE:
            row(covering, kind='roof-ceiling', areaSquareFeet=number(covering, 'Area'), uValue=u_value(covering),
                construction=house.substitute(identity(covering), 'construction', 'deck-on-joists'),
                insulationRValue=1 / u_value(covering), roof=roof(house, text(covering, 'InteriorAdjacentTo')))
    for floor in house.all('Floor'):
        if text(floor, 'InteriorAdjacentTo') not in INSIDE:
            continue
        beyond = text(floor, 'ExteriorAdjacentTo')
        if shared(floor, beyond):
            continue
        base = {'areaSquareFeet': number(floor, 'Area'), 'uValue': u_value(floor)}
        heats = {'uValueWhileFloorHeats': u_value(floor) if radiant else None}
        if beyond == 'outside':
            row(floor, kind='floor-over-open-air', **base, **heats)
            continue
        ceiling = beyond.startswith('attic') or text(floor, 'FloorOrCeiling') == 'ceiling'
        row(floor, kind='partition-ceiling' if ceiling else 'partition-floor', **base,
            bufferSpaceId=buffer_space(house, beyond), **({} if ceiling else heats))
    for slab in house.all('Slab'):
        location = text(slab, 'InteriorAdjacentTo')
        if location not in INSIDE:
            continue
        area, edge = number(slab, 'Area'), 'PerimeterInsulation/Layer/'
        below = 'UnderSlabInsulation/Layer/'
        spans = text(slab, below + 'InsulationSpansEntireSlab') == 'true'
        width = shortest_side(house, location) or house.substitute(identity(slab), 'wholeFloorShortestWidthFeet', area ** 0.5)
        depth = max([number(w, 'DepthBelowGrade') for w in house.all('FoundationWall')
                     if text(w, 'InteriorAdjacentTo') == location] or [0.0])
        row(slab, kind='slab', areaSquareFeet=area, exposedPerimeterFeet=number(slab, 'ExposedPerimeter'),
            depthBelowGradeFeet=number(slab, 'DepthBelowGrade', depth), wholeFloorShortestWidthFeet=width,
            edgeInsulation=board('depthFeet', number(slab, edge + 'NominalRValue'), number(slab, edge + 'InsulationDepth')),
            underInsulation=board('widthFeet', number(slab, below + 'NominalRValue'),
                                  width if spans else number(slab, below + 'InsulationWidth')),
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
    if coverage == 0:
        return None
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
                'depthFeet': depth, 'aboveGlassFeet': number(overhang, 'DistanceToTopOfWindow'),
                'glassHeightFeet': number(overhang, 'DistanceToBottomOfWindow') - number(overhang, 'DistanceToTopOfWindow')}})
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
            'uValueCovers': 'dome-material' if text(skylight, 'GlassType') == 'dome' else 'panel', 'curb': part('Curb'), 'shaft': part('Shaft')})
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
    tables = house.all('DefaultTableDuctLoad')
    if not tables and house.one('AirDistribution') is not None:
        house.substitute('ducts', 'ducts', 'none: the file describes ducts for a method Manual J does not use')
    ducted = {identity(d) for d in house.all('HVACDistribution') if d.find('DistributionSystemType/AirDistribution') is not None}

    def runs_through(tag):
        links = [e.find('DistributionSystem') for e in house.all(tag)]
        return any(link is not None and link.get('idref') in ducted for link in links)

    pump = runs_through('HeatPump')
    heats, cools = pump or runs_through('HeatingSystem'), pump or runs_through('CoolingSystem')
    rows = []
    for table in tables:
        supply, back = number(table, 'SupplySurfaceArea'), number(table, 'ReturnSurfaceArea')
        leakage, lookup = LEAKAGE[text(table, 'LeakageLevel')], number(table, 'LookupFloorArea')
        extent = {'kind': 'share', 'share': number(table, 'DSF', 1.0)} if supply is None else {
            'kind': 'areas', 'supplySquareFeet': supply, 'returnSquareFeet': back}
        if leakage in ('notably-sealed', 'extremely-sealed'):
            house.substitute('ducts', 'leakageTested', True)
        rows.append({'table': text(table, 'TableNumber'), 'serves': 'both' if heats and cools else 'heating' if heats else 'cooling',
                     'lookupFloorAreaSquareFeet': {'heating': lookup, 'cooling': lookup},
                     'insulationRValue': number(table, 'InsulationRValue'), 'leakage': leakage, 'leakageTested': True,
                     'extent': extent})
    return rows


def split_by_direction(house, rows, opened):
    """Windows can face other ways than the wall the file hangs them on. Give each direction its own part of the wall."""
    facing = {identity(w): azimuth(house, w) for w in house.all('Window')}
    walls = {identity(w): w for w in house.all('Wall')}
    parts = []
    for wall in rows:
        hung = [o for o in opened if o['surfaceId'] == wall['id'] and o['id'] in facing]
        sides = sorted({facing[o['id']] for o in hung})
        element = walls.get(wall['id'])
        directed = element is not None and (element.find('Azimuth') is not None or element.find('Orientation') is not None)
        if wall['kind'] != 'exterior-wall' or not sides or directed and sides == [wall['azimuthDegrees']]:
            parts.append(wall)
            continue
        if directed:
            sides = sorted({*sides, wall['azimuthDegrees']})
        others = [o for o in opened if o['surfaceId'] == wall['id'] and o not in hung]
        spare = (wall['areaSquareFeet'] - sum(o['areaSquareFeet'] for o in hung + others)) / len(sides)
        for side in sides:
            part = f"{wall['id']}@{side:g}"
            own = [o for o in hung if facing[o['id']] == side] + (others if side == sides[0] else [])
            for opening in own:
                opening['surfaceId'] = part
            parts.append({**wall, 'id': part, 'azimuthDegrees': side,
                          'areaSquareFeet': spare + sum(o['areaSquareFeet'] for o in own)})
    return parts


def infiltration(house):
    measured = house.one('AirInfiltrationMeasurement')
    area = number(measured, 'EffectiveLeakageArea')
    description = text(measured, 'LeakinessDescription')
    if area is None and description is None:
        fail('no leakage area or tightness')
    wind = {'shieldingClass': int(house.lab['design']['inputs']['infiltrationShieldingClass']),
            'winterWindMph': 15.0, 'summerWindMph': 7.5}
    fireplaces = [{'tightness': house.substitute('infiltration', 'fireplace tightness', 'average')}
                  for part in house.all('FuelLoad') if text(part, 'FuelLoadType') == 'fireplace']
    building = house.one('BuildingConstruction')
    return {'storiesAboveGrade': int(number(building, 'NumberofConditionedFloorsAboveGrade', 1.0)),
            'exposures': 'three-or-four' if text(building, 'ResidentialFacilityType') == 'single-family detached' else 'one-or-two',
            'leakage': {'kind': 'leakage-area', 'at4PascalsSquareInches': area, **wind, 'fireplaces': fireplaces} if area else
            {'kind': 'tightness', 'tightness': TIGHTNESS[description], 'fireplaces': fireplaces}}


def rewrite(path):
    house = House(path)
    design, site = house.one('HVACSizingControl').find('ManualJInputs'), house.one('Site')
    spaces, system = house.all('Space'), 'system'
    conditioned = number(house.one('BuildingConstruction'), 'ConditionedFloorArea')
    volume = house.lab['construction']['aboveGradeVolume']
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
              'volumeAboveGradeCubicFeet': volume * area / conditioned,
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
    opened = openings(house, {row['id'] for row in rows})
    rows = split_by_direction(house, rows, opened)
    soil, moisture = text(house.one('Soil'), 'SoilType'), text(house.one('Soil'), 'MoistureType')
    return {'house': {
        'conditions': {
            'latitudeDegrees': number(site, 'GeoLocation/Latitude'), 'elevationFeet': number(site, 'Elevation'),
            'soil': {'texture': 'light' if soil in ('sand', 'gravel', 'silt') else
                     'heavy' if soil == 'clay' else house.substitute('site', 'soil.texture', 'heavy'),
                     'moisture': 'dry' if moisture == 'dry' else
                     'wet' if moisture in ('wet', 'mixed') else house.substitute('site', 'soil.moisture', 'wet')},
            'heating': {'outdoorF': number(design, 'HeatingDesignTemperature'),
                        'indoorF': number(design, 'HeatingSetpoint', 70.0)},
            'cooling': {'outdoorF': number(design, 'CoolingDesignTemperature'),
                        'indoorF': number(design, 'CoolingSetpoint', 75.0),
                        'grainsDifference': number(design, 'HumidityDifference', house.lab['design']['inputs']['humidityDifference']),
                        'dailyRange': text(design, 'DailyTemperatureRange')}},
        'systems': [{'id': system, 'name': system, 'coolingControl': 'zoned' if peaks == {'peak'} else 'single-zone',
                     'ducts': ducts(house),
                     'blowerHeatBtuh': number(house.one('AirDistribution'), 'extension/ManualJInputs/BlowerFanHeatBtuh', 0.0),
                     'pipeLossBtuh': number(house.one('HydronicDistribution'), 'extension/ManualJInputs/HotWaterPipingBtuh', 0.0),
                     'humidificationBtuh': 0.0, 'moistureMigrationBtuh': 0.0}],
        'zones': [{'id': 'zone', 'name': 'zone', 'systemId': system}],
        'rooms': rooms, 'surfaces': rows, 'openings': opened,
        'bufferSpaces': list(house.buffers.values()), 'infiltration': infiltration(house),
        'ventilation': ventilation(house, system)}, 'substitutions': house.substitutions}


if __name__ == '__main__':
    if len(sys.argv) != 3:
        fail(__doc__)
    source, out = Path(sys.argv[1]), Path(sys.argv[2])
    if sys.argv[1] == 'all':
        out.mkdir(parents=True, exist_ok=True)
        for example in EXAMPLES.glob('*.xml'):
            (out / f'{example.stem}.json').write_text(json.dumps(rewrite(example), indent=1))
    else:
        out.write_text(json.dumps(rewrite(source if source.suffix == '.xml' else EXAMPLES / f'{source}.xml'), indent=1))
