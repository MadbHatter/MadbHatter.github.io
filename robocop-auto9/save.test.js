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

// ---- a tiny writer for the save format (see the layout comment in save.js) ----

const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
const f32 = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v); return b; };
const str = (s) => Buffer.concat([i32(s.length + 1), Buffer.from(s + '\0', 'latin1')]);
const cat = (...parts) => Buffer.concat(parts);

const tag = (name, type, value, extra = Buffer.alloc(0)) => cat(str(name), str(type), i32(value.length), i32(0), extra, Buffer.from([0]), value);
const props = (...tags) => cat(...tags, str('None'));
const int = (name, v) => tag(name, 'IntProperty', i32(v));
const float = (name, v) => tag(name, 'FloatProperty', f32(v));
const name = (n, v) => tag(n, 'NameProperty', str(v));
const strProp = (n, v) => tag(n, 'StrProperty', str(v));
const enumProp = (n, enumName, v) => tag(n, 'EnumProperty', str(v), str(enumName));
const struct = (n, structName, body) => tag(n, 'StructProperty', body, cat(str(structName), Buffer.alloc(16)));
const structArray = (n, structName, elements) => {
    const inner = cat(str(n), str('StructProperty'), i32(0), i32(0), str(structName), Buffer.alloc(16), Buffer.from([0]));
    return tag(n, 'ArrayProperty', cat(i32(elements.length), inner, ...elements), str('StructProperty'));
};
const map = (n, keyType, valueType, pairs) => tag(n, 'MapProperty', cat(i32(0), i32(pairs.length), ...pairs.flat()), cat(str(keyType), str(valueType)));
const inlineObject = (n, cls, body) => tag(n, 'ObjectProperty', cat(i32(0), str(cls), str('/Game/Blueprints/Items/Chips/B_ChipItem'), i32(body.length), i32(0), body, Buffer.alloc(8)));
const nullObject = (n) => tag(n, 'ObjectProperty', cat(i32(0), i32(0), Buffer.alloc(21)));

const record = (objPath, cls, body) => {
    const b = cat(i32(0), i32(0), str(cls), str('/Script/Game'), i32(body.length), i32(0), body, i32(0));
    return cat(str(objPath), str(cls), i32(b.length), b, i32(0));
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

const live = '/Game/Maps/L19_PoliceStation_ALL.L19_PoliceStation_ALL:PersistentLevel.BP_MyGameState_C_0';
const stale = '/Game/Maps/L18_Hospital_ALL.L18_Hospital_ALL:PersistentLevel.BP_MyGameState_C_0';

function saveFile() {
    const data = cat(
        i32(9), str('1.7.0.0'), i32(0),
        record(`${stale}.PlayerProgressionManager`, 'PlayerProgressionManager', progression('Tier3_1', 2, [['Tier3_1', assigned([4, 'B_OCP_Chip_C_1', 0])]])),
        record(`${stale}.Backpack_0`, 'Backpack', props(structArray('ChipsSlots', 'BackpackSlot', []))),
        record(live, 'BP_MyGameState_C', props(int('Day', 3))),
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
    );
    return new Uint8Array(cat(zlib.deflateSync(data), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(data.length); return b; })()));
}

test('reads the live player data and ignores stale copies from older levels', async () => {
    const s = await Auto9Save.load(saveFile());
    assert.strictEqual(s.version, '1.7.0.0');
    assert.strictEqual(s.level, 'L19_PoliceStation_ALL');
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
});

test('rejects files that are not saves', async () => {
    await assert.rejects(Auto9Save.load(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), /not a RoboCop/);
    const notASave = zlib.deflateSync(Buffer.from('hello world, definitely not a save'));
    const withSize = new Uint8Array(cat(notASave, (() => { const b = Buffer.alloc(4); b.writeUInt32LE(34); return b; })()));
    await assert.rejects(Auto9Save.load(withSize), /truncated|not a RoboCop|game state/);
});
