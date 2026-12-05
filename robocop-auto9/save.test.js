// Run from the repo root with: node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const ctx = { TextDecoder, DataView, Blob, Response, DecompressionStream, Uint8Array };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'save.js'), 'utf8') + '\nthis.Auto9Save = Auto9Save;', ctx);
const { Auto9Save } = ctx;

// ---- a tiny writer for both save formats (see the layout comment in save.js) ----
// Set `format` before building a save: 9 = Rogue City, 10 = Unfinished Business (UE 5.4 tags).

let format = 9;
const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
const f32 = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v); return b; };
const str = (s) => Buffer.concat([i32(s.length + 1), Buffer.from(s + '\0', 'latin1')]);
const cat = (...parts) => Buffer.concat(parts);

// A property type as format 10 writes it: a name and its parameters, e.g. T('ArrayProperty', T('IntProperty')).
const T = (typeName, ...params) => ({ typeName, params });
const typeTree = (t) => cat(str(t.typeName), i32(t.params.length), ...t.params.map(typeTree));
// Format 9 writes the type's name, then extras taken from its parameters.
function oldExtras(t) {
    const p = t.params.map(x => str(x.typeName));
    switch (t.typeName) {
        case 'StructProperty': return cat(p[0], Buffer.alloc(16)); // + struct guid
        case 'EnumProperty':
        case 'ArrayProperty':
        case 'MapProperty': return cat(...p);
        default: return Buffer.alloc(0);
    }
}
const tag = (name, type, value) => (format >= 10
    ? cat(str(name), typeTree(type), i32(value.length), Buffer.from([0]), value) // flags 0
    : cat(str(name), str(type.typeName), i32(value.length), i32(0), oldExtras(type), Buffer.from([0]), value));
const props = (...tags) => cat(...tags, str('None'));
const objectProps = (body) => (format >= 10 ? cat(Buffer.from([0]), body) : body); // + control byte
const int = (name, v) => tag(name, T('IntProperty'), i32(v));
const float = (name, v) => tag(name, T('FloatProperty'), f32(v));
const name = (n, v) => tag(n, T('NameProperty'), str(v));
const strProp = (n, v) => tag(n, T('StrProperty'), str(v));
// A bool's value is in its tag: a byte before the guid flag in format 9, flag bit 0x10 in format 10.
const bool = (n, v) => (format >= 10
    ? cat(str(n), typeTree(T('BoolProperty')), i32(0), Buffer.from([v ? 0x10 : 0]))
    : cat(str(n), str('BoolProperty'), i32(0), i32(0), Buffer.from([v ? 1 : 0, 0])));
const enumProp = (n, enumName, v) => tag(n, T('EnumProperty', T(enumName)), str(v));
const struct = (n, structName, body) => tag(n, T('StructProperty', T(structName)), body);
const structArray = (n, structName, elements) => {
    // Format 9 repeats one element tag after the count; format 10 has it in the type.
    const inner = format >= 10 ? Buffer.alloc(0) : cat(str(n), str('StructProperty'), i32(0), i32(0), str(structName), Buffer.alloc(16), Buffer.from([0]));
    return tag(n, T('ArrayProperty', T('StructProperty', T(structName))), cat(i32(elements.length), inner, ...elements));
};
const map = (n, keyType, valueType, pairs) => tag(n, T('MapProperty', T(keyType), T(valueType)), cat(i32(0), i32(pairs.length), ...pairs.flat()));
const inlineObject = (n, cls, body) => {
    const b = objectProps(body);
    return tag(n, T('ObjectProperty'), cat(i32(0), str(cls), str('/Game/Blueprints/Items/Chips/B_ChipItem'), i32(b.length), i32(0), b, Buffer.alloc(8)));
};
const nullObject = (n) => tag(n, T('ObjectProperty'), cat(i32(0), i32(0), Buffer.alloc(21)));

const record = (objPath, cls, body) => {
    const b = objectProps(body);
    if (format >= 10) { // one more body field, left out of the record size
        const full = cat(i32(0), i32(10), i32(0), str(cls), str('/Script/Game'), i32(b.length), i32(0), b, i32(0));
        return cat(str(objPath), str(cls), i32(full.length - 4), full, i32(0));
    }
    const full = cat(i32(0), i32(0), str(cls), str('/Script/Game'), i32(b.length), i32(0), b, i32(0));
    return cat(str(objPath), str(cls), i32(full.length), full, i32(0));
};

const assigned = (...chips) => props(map('AssignedChips', 'IntProperty', 'StructProperty',
    chips.map(([slot, id, rot]) => [i32(slot), props(strProp('ChipId', id), int('RotationOffset', rot))])));

function progression(active, technology, boards) {
    return props(
        structArray('AttributeCache', 'AttributeCacheEntry', [
            props(name('AttributeName', 'ArmorLevel'), float('AttributeValue', 4)),
            props(name('AttributeName', 'TechnologyLevel'), float('AttributeValue', technology)),
        ]),
        struct('SavedLocation', 'Vector', Buffer.alloc(24)), // binary struct the reader must skip
        name('ActiveWeaponBoard', active),
        map('WeaponBoards', 'NameProperty', 'StructProperty', boards.map(([id, body]) => [str(id), body])),
    );
}

const steelMill = '/Game/Maps/L06_SteelMill/L06_SteelMill_Gameplay.L06_SteelMill_Gameplay:PersistentLevel';
const stale = '/Game/Maps/L18_Hospital_ALL.L18_Hospital_ALL:PersistentLevel.BP_MyGameState_C_0';

// Rogue City writes the game state into the level it saved in; Unfinished Business always into
// MAP_StartingMap, with the level named in SavedLevelName.
function saveFile(saveFormat) {
    format = saveFormat;
    const ub = format >= 10;
    const live = ub
        ? '/Game/Maps/MAP_StartingMap.MAP_StartingMap:PersistentLevel.BP_MyGameState_DLC_C_0'
        : '/Game/Maps/L19_PoliceStation_ALL.L19_PoliceStation_ALL:PersistentLevel.BP_MyGameState_C_0';
    const data = cat(
        i32(format), str('1.7.0.0'), i32(0),
        record(`${stale}.PlayerProgressionManager`, 'PlayerProgressionManager', progression('Tier3_1', 2, [['Tier3_1', assigned([4, 'B_OCP_Chip_C_1', 0])]])),
        record(`${stale}.Backpack_0`, 'Backpack', props(structArray('ChipsSlots', 'BackpackSlot', []))),
        record(live, ub ? 'BP_MyGameState_DLC_C' : 'BP_MyGameState_C',
            ub ? props(int('Day', 3), name('SavedLevelName', 'DLC_L05_Commercial_ALL')) : props(int('Day', 3))),
        record(`${live}.PlayerProgressionManager`, 'PlayerProgressionManager', progression('Tier4_2', 10, [
            ['Tier4_2', assigned([25, 'B_OCP_Chip_C_84', 3], [1, 'ChipItem_24', 0])],
            ['Tier3_2', props()],
        ])),
        record(`${live}.Backpack_0`, 'Backpack', props(structArray('ChipsSlots', 'BackpackSlot', [
            props(strProp('UniqueItemId', 'B_OCP_Chip_C_84'), inlineObject('Item', 'B_OCP_Chip_C', props(
                enumProp('ConnectionType', 'EChipConnectionType', 'EChipConnectionType::LShape'), int('Boost', 23), int('RotationOffset', 3), int('ChipTier', 1)))),
            props(strProp('UniqueItemId', 'ChipItem_24'), inlineObject('Item', 'ChipItem', props(int('Boost', 18)))), // Omni is the enum default
            props(strProp('UniqueItemId', ''), nullObject('Item')),
        ]))),
        record(`${steelMill}.BP_OCP_Chest_C_3`, 'BP_OCP_Chest_C', props(bool('bLooted', true))),
        record(`${steelMill}.B_LootItem_C_7`, 'B_LootItem_C', props(int('Amount', 0))), // picked up
        record(`${steelMill}.B_LootItem_C_8`, 'B_LootItem_C', props(int('Amount', 1))), // still there
        record(`${steelMill}.B_LootItem_C_8.Part`, 'B_LootItem_C', props(int('Amount', 0))), // not an actor
        record(`${steelMill}.B_SkillItem_C_0`, 'B_SkillItem_C', props()), // says nothing
    );
    return new Uint8Array(cat(zlib.deflateSync(data), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(data.length); return b; })()));
}

for (const [saveFormat, game, level] of [[9, 'rogueCity', 'L19_PoliceStation_ALL'], [10, 'unfinishedBusiness', 'DLC_L05_Commercial_ALL']]) {
    test(`reads the live player data and ignores stale copies from older levels (${game} format)`, async () => {
        const s = await Auto9Save.load(saveFile(saveFormat));
        assert.strictEqual(s.version, '1.7.0.0');
        assert.strictEqual(s.game, game);
        assert.strictEqual(s.level, level);
        assert.strictEqual(s.activeBoard, 'Tier4_2');
        assert.strictEqual(s.technology, 10);
        assert.deepStrictEqual(JSON.parse(JSON.stringify(s.boards)), {
            Tier4_2: [{ slot: 25, chipId: 'B_OCP_Chip_C_84' }, { slot: 1, chipId: 'ChipItem_24' }],
            Tier3_2: [],
        });
        assert.deepStrictEqual(JSON.parse(JSON.stringify(s.chips)), [
            { id: 'B_OCP_Chip_C_84', shape: 'LShape', rotation: 3, boost: 23, tier: 1 },
            { id: 'ChipItem_24', shape: 'Omni', rotation: 0, boost: 18, tier: 0 },
        ]);
        const id = (actor) => Auto9Save.markerId(`L06_SteelMill_Gameplay.${actor}`);
        assert.deepStrictEqual(JSON.parse(JSON.stringify(s.loot)), {
            [id('BP_OCP_Chest_C_3')]: true,
            [id('B_LootItem_C_7')]: true,
            [id('B_LootItem_C_8')]: false,
        });
    });
}

test('marker ids hash like the published map data (CRC-32 in base 36)', () => {
    assert.strictEqual(Auto9Save.markerId('123456789'), (0xCBF43926).toString(36)); // the CRC-32 check value
    assert.strictEqual(Auto9Save.markerId('L06_SteelMill_Gameplay.B_WeaponUpgradeBoardItem_C_1'), 'w4mmzs'); // in data.js
});

test('rejects files that are not saves', async () => {
    await assert.rejects(Auto9Save.load(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), /not a RoboCop/);
    const notASave = zlib.deflateSync(Buffer.from('hello world, definitely not a save'));
    const withSize = new Uint8Array(cat(notASave, (() => { const b = Buffer.alloc(4); b.writeUInt32LE(34); return b; })()));
    await assert.rejects(Auto9Save.load(withSize), /truncated|not a RoboCop|game state/);
});
